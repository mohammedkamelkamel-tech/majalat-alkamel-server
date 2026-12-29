'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
  isZipBuffer,
  createZipBuffer,
  readZipEntries,
  readZipEntriesAsync,
  inspectZipDirectory,
  extractZipEntryBufferAsync,
  extractZipEntryToFileStreaming
} = require('../lib/zip-archive');
const { normalizePathNorm } = require('../lib/db');

const BACKUP_FILE_EXT_RE = /\.zip$/i;
const SAFE_BACKUP_NAME_RE = /^[^<>:"/\\|?*\u0000-\u001F\u007F]{3,220}\.zip$/i;
const DISALLOWED_DB_EXT_RE = /\.(db|sqlite|sqlite3|bak)$/i;
const WINDOWS_RESERVED_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;
const LIVE_DB_BASENAME_RE = /^(magazine|estra7ah)\.db(-(wal|shm|journal))?$/i;
const ALKAMEL_BACKUP_HINT_RE = /(alkamel|estra7|straha|backup|snapshot|pre-restore|initial-release|نسخ|الكامل|استراح)/i;
const PRE_RESTORE_NAME_RE = /^(alkamel-)?pre-restore-/i;
const SQLITE_HEADER = Buffer.from('SQLite format 3\0', 'ascii');
const MAX_STORED_BACKUPS = 40;
const MAX_PRE_RESTORE_BACKUPS = 2;
const PRE_RESTORE_DEDUP_WINDOW_MS = 5 * 60 * 1000;
const ALLOWED_IMAGE_EXT_RE = /\.(jpg|jpeg|png|webp|gif|bmp|svg|ico|avif)$/i;
const DEFAULT_RESTORE_STAGE_TIMEOUTS_MS = {
  extraction: 45000,
  'db-checkpoint': 20000,
  'pre-restore-zip': 30000,
  swap: 45000,
  reopen: 20000
};

const NOTIFICATION_SETTING_KEYS = [
  'notifications_enabled',
  'notify_on_new_content',
  'notify_on_auto_scan',
  'popups_enabled',
  'popup_default_cooldown_minutes',
  'popup_default_max_shows',
  'notifications_retention_limit',
  'show_app_promo_card',
  'show_app_hero_cta',
  'show_app_wide_banner',
  'app_promo_url',
  'show_promo_banner_slider',
  'promo_banner_interval_sec',
  'promo_banner_lines_json'
];

const SAFE_SETTINGS_ALLOWLIST = new Set([
  'site_name',
  'site_subtitle',
  'default_theme',
  'terms_text',
  'welcome_message',
  'footer_text',
  'contact_info',
  'movies_root_path',
  'announcement_ticker',
  'view_speed_kbps',
  'download_speed_kbps',
  'enable_speed_limit',
  'global_allow_downloads',
  'global_view_speed_kbps',
  'global_stream_speed_kbps',
  'global_download_speed_kbps',
  'allowed_download_extensions',
  'download_pause_schedule_enabled',
  'download_pause_schedule_days',
  'download_pause_schedule_start',
  'download_pause_schedule_end',
  'download_pause_schedule_timezone',
  'show_live_button',
  'active_theme_id',
  'accent_color',
  'show_new_badge',
  'show_views_counter',
  ...NOTIFICATION_SETTING_KEYS
]);

function sanitizeRestoredLink(raw, { allowExternal = false } = {}) {
  const clean = String(raw || '').trim();
  if (!clean || clean.length > 500) return '';
  if (/[\u0000-\u001F\u007F\s]/.test(clean) || clean.includes('..') || clean.startsWith('//')) return '';
  const low = clean.toLowerCase();
  if (low.startsWith('javascript:') || low.startsWith('data:') || low.startsWith('vbscript:') || low.startsWith('file:')) {
    return '';
  }
  if (clean.startsWith('#/')) {
    return /^#\/[a-zA-Z0-9_\-/?=&.%]*$/.test(clean) ? clean : '';
  }
  if (clean.startsWith('/')) {
    return /^\/[a-zA-Z0-9_\-/?=&.%#]*$/.test(clean) ? clean : '';
  }
  if (allowExternal && (low.startsWith('https://') || low.startsWith('http://'))) {
    try {
      const parsed = new URL(clean);
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') return parsed.toString();
    } catch (_e) { /* invalid url */ }
  }
  return '';
}

function sanitizeRestoredLocalImageUrl(raw) {
  const clean = String(raw || '').trim();
  if (!clean || clean.includes('..')) return '';
  if (/^\/(uploads\/(announcements|banners|posters|avatars)\/[a-zA-Z0-9._%-]+|api\/(item-poster|section-poster|image)\/\d+(\?[^\s"<>]*)?)$/.test(clean)) {
    return clean;
  }
  return '';
}

function computeNotificationStatsFromDb(db, nowMs = Date.now()) {
  const announcements = safeAll(db, 'SELECT status, starts_at_ms, ends_at_ms FROM popup_announcements');
  let activeAnnouncements = 0;
  let scheduledAnnouncements = 0;
  let stoppedAnnouncements = 0;
  let expiredAnnouncements = 0;
  for (const row of announcements) {
    if (String(row.status) === 'stopped') {
      stoppedAnnouncements++;
    } else if (Number(row.starts_at_ms || 0) > nowMs) {
      scheduledAnnouncements++;
    } else if (Number(row.ends_at_ms || 0) > 0 && Number(row.ends_at_ms || 0) <= nowMs) {
      expiredAnnouncements++;
    } else {
      activeAnnouncements++;
    }
  }
  return {
    totalNotifications: safeCount(db, 'notifications'),
    totalAnnouncements: announcements.length,
    activeAnnouncements,
    scheduledAnnouncements,
    stoppedAnnouncements,
    expiredAnnouncements,
    promoBannersCount: safeCount(db, 'promo_banner_slides')
  };
}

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

function formatDateOnly(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate())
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

function isSafeBackupFileName(fileName) {
  const clean = String(fileName || '').trim();
  if (!clean || clean.length < 3 || clean.length > 220) return false;
  if (clean.startsWith('.') || clean.includes('..') || clean.includes('/') || clean.includes('\\') || clean.includes('\0')) {
    return false;
  }
  if (!SAFE_BACKUP_NAME_RE.test(clean)) return false;
  if (WINDOWS_RESERVED_NAME_RE.test(clean)) return false;
  if (LIVE_DB_BASENAME_RE.test(clean)) return false;
  return true;
}

function normalizeSafeBackupRelPath(relPath) {
  const raw = String(relPath || '').trim().replace(/\\/g, '/');
  if (!raw || raw.startsWith('/') || raw.includes('\0')) return null;
  const parts = raw.split('/').filter(Boolean);
  if (parts.length === 0 || parts.length > 2) return null;
  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i];
    if (!seg || seg === '.' || seg === '..' || seg.startsWith('.') || seg.includes('..')) return null;
    if (/[\u0000-\u001F\u007F<>:"|?*]/.test(seg)) return null;
    if (WINDOWS_RESERVED_NAME_RE.test(seg)) return null;
  }
  if (!isSafeBackupFileName(parts[parts.length - 1])) return null;
  return parts.join('/');
}

function resolveSafeBackupPath(backupsDir, fileName) {
  const raw = String(fileName || '').trim();
  if (!raw) return null;
  const safeRel = normalizeSafeBackupRelPath(raw);
  if (!safeRel) return null;
  const resolvedDir = path.resolve(backupsDir);
  const fullPath = path.resolve(resolvedDir, safeRel);
  if (!fullPath.startsWith(resolvedDir + path.sep)) return null;
  return fullPath;
}

function normalizeBackupRootEntries(backupsDir, extraDirs = []) {
  const roots = [];
  const seen = new Set();
  const addRoot = (rawEntry, id, defaultLabel, isPrimary) => {
    const entryObj = (rawEntry && typeof rawEntry === 'object') ? rawEntry : { dir: rawEntry };
    const rawDir = String(entryObj.dir || '').trim();
    if (!rawDir) return;
    const resolved = path.resolve(rawDir);
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) return;
    seen.add(key);
    roots.push({
      id: String(entryObj.id || id),
      dir: resolved,
      label: String(entryObj.label || defaultLabel || path.basename(resolved) || resolved),
      isPrimary: Boolean(isPrimary),
      matchOnlyAlkamel: Boolean(entryObj.matchOnlyAlkamel),
      includeSubdirs: entryObj.includeSubdirs !== false
    });
  };

  addRoot(backupsDir, 'primary', 'مجلد النسخ الحالي', true);
  if (Array.isArray(extraDirs)) {
    extraDirs.forEach((item, idx) => {
      addRoot(item, `extra_${idx}`, 'مسار احتياطي سابق', false);
    });
  }
  return roots;
}

function resolveSafeBackupPathInDirs(backupsDir, fileName, { extraDirs = [], sourceId = '', relPath = '' } = {}) {
  const roots = normalizeBackupRootEntries(backupsDir, extraDirs);
  const candidateRel = String(relPath || fileName || '').trim();
  const safeRel = normalizeSafeBackupRelPath(candidateRel);
  if (!safeRel) return null;

  const orderedRoots = sourceId
    ? [...roots.filter((r) => r.id === sourceId), ...roots.filter((r) => r.id !== sourceId)]
    : roots;

  for (const root of orderedRoots) {
    const direct = resolveSafeBackupPath(root.dir, safeRel);
    if (direct && fs.existsSync(direct)) {
      try {
        if (fs.statSync(direct).isFile()) {
          return { fullPath: direct, rootDir: root.dir, sourceId: root.id, sourceLabel: root.label, isPrimaryDir: root.isPrimary, name: path.basename(direct) };
        }
      } catch (_e) { /* ignore */ }
    }
    // If caller passed basename only, also check immediate 1-level subdirectories of this root
    if (!safeRel.includes('/') && root.includeSubdirs && fs.existsSync(root.dir)) {
      try {
        const subEntries = fs.readdirSync(root.dir, { withFileTypes: true });
        for (const sub of subEntries) {
          if (!sub.isDirectory() || sub.isSymbolicLink() || sub.name.startsWith('.')) continue;
          const nested = resolveSafeBackupPath(root.dir, `${sub.name}/${safeRel}`);
          if (nested && fs.existsSync(nested)) {
            try {
              if (fs.statSync(nested).isFile()) {
                return { fullPath: nested, rootDir: root.dir, sourceId: root.id, sourceLabel: root.label, isPrimaryDir: false, name: path.basename(nested) };
              }
            } catch (_e) { /* ignore */ }
          }
        }
      } catch (_e) { /* ignore */ }
    }
  }
  return null;
}

function hasValidBackupMagicHeader(fullPath, ext) {
  if (ext !== '.zip') return false;
  try {
    const fd = fs.openSync(fullPath, 'r');
    try {
      const hdr = Buffer.alloc(4);
      const bytesRead = fs.readSync(fd, hdr, 0, 4, 0);
      if (bytesRead < 4) return false;
      return hdr[0] === 0x50 && hdr[1] === 0x4b && (hdr[2] === 0x03 || hdr[2] === 0x05 || hdr[2] === 0x07);
    } finally {
      fs.closeSync(fd);
    }
  } catch (_e) {
    return false;
  }
}

function classifyBackupFileName(name) {
  const clean = path.basename(String(name || '').trim());
  const isPreRestore = PRE_RESTORE_NAME_RE.test(clean);
  return {
    extension: '.zip',
    format: 'zip',
    formatLabel: isPreRestore ? 'نسخة أمان (ZIP)' : 'ZIP',
    isPreRestore
  };
}

function listBackupSnapshots(backupsDir, options = {}) {
  const resolvedDir = path.resolve(backupsDir);
  fs.mkdirSync(resolvedDir, { recursive: true });

  const extraDirs = Array.isArray(options.extraDirs) ? options.extraDirs : [];
  const includeSubdirs = options.includeSubdirs !== undefined ? Boolean(options.includeSubdirs) : extraDirs.length > 0;
  const excludeSet = new Set(
    (Array.isArray(options.excludePaths) ? options.excludePaths : [])
      .filter(Boolean)
      .map((p) => {
        const r = path.resolve(p);
        return process.platform === 'win32' ? r.toLowerCase() : r;
      })
  );

  const roots = normalizeBackupRootEntries(resolvedDir, extraDirs);
  const seenFiles = new Set();
  const collected = [];

  const inspectFile = (fullPath, relPath, root, isDirectPrimary) => {
    const absKey = process.platform === 'win32' ? fullPath.toLowerCase() : fullPath;
    if (seenFiles.has(absKey) || excludeSet.has(absKey)) return;
    const baseName = path.basename(fullPath);
    if (!isSafeBackupFileName(baseName)) return;
    let stat;
    try {
      stat = fs.statSync(fullPath);
    } catch (_e) {
      return;
    }
    if (!stat.isFile() || stat.size <= 0) return;

    const ext = path.extname(baseName).toLowerCase();
    if (!BACKUP_FILE_EXT_RE.test(baseName)) return;
    if (root.matchOnlyAlkamel) {
      const nameMatches = ALKAMEL_BACKUP_HINT_RE.test(baseName);
      if (!nameMatches && !hasValidBackupMagicHeader(fullPath, ext)) return;
      if (ext === '.zip' && !nameMatches) return;
    }

    seenFiles.add(absKey);
    const meta = classifyBackupFileName(baseName);
    collected.push({
      name: baseName,
      relPath,
      sourceDir: root.dir,
      sourceId: root.id,
      sourceLabel: isDirectPrimary ? root.label : (root.isPrimary ? `${root.label} (${path.dirname(relPath)})` : root.label),
      isPrimaryDir: Boolean(isDirectPrimary),
      extension: meta.extension,
      format: meta.format,
      formatLabel: meta.formatLabel,
      isPreRestore: meta.isPreRestore,
      sizeBytes: stat.size,
      createdAt: stat.mtime.toISOString()
    });
  };

  for (const root of roots) {
    if (!fs.existsSync(root.dir)) continue;
    let entries;
    try {
      entries = fs.readdirSync(root.dir, { withFileTypes: true });
    } catch (_e) {
      continue;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink() || entry.name.startsWith('.')) continue;
      const fullPath = path.join(root.dir, entry.name);
      if (entry.isFile()) {
        inspectFile(fullPath, entry.name, root, root.isPrimary);
      } else if (entry.isDirectory() && includeSubdirs && root.includeSubdirs && !root.matchOnlyAlkamel) {
        let subEntries;
        try {
          subEntries = fs.readdirSync(fullPath, { withFileTypes: true });
        } catch (_e) {
          continue;
        }
        for (const sub of subEntries) {
          if (!sub.isFile() || sub.isSymbolicLink() || sub.name.startsWith('.')) continue;
          inspectFile(path.join(fullPath, sub.name), `${entry.name}/${sub.name}`, root, false);
        }
      }
    }
  }

  return collected.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.name.localeCompare(a.name));
}

function pruneOldBackups(backupsDir, maxCount = MAX_STORED_BACKUPS) {
  try {
    const entries = listBackupSnapshots(backupsDir, { includeSubdirs: false }).filter((s) => s.isPrimaryDir);
    if (entries.length <= maxCount) return;
    for (const item of entries.slice(maxCount)) {
      const target = resolveSafeBackupPath(backupsDir, item.name);
      if (target && fs.existsSync(target)) {
        try { fs.unlinkSync(target); } catch (_e) { /* ignore */ }
      }
    }
  } catch (_e) { /* ignore */ }
}

function pruneExcessPreRestoreBackups(backupsDir, maxSafety = MAX_PRE_RESTORE_BACKUPS) {
  try {
    const preList = listBackupSnapshots(backupsDir, { includeSubdirs: false }).filter((s) => s.isPrimaryDir && s.isPreRestore);
    if (preList.length <= maxSafety) return;
    for (const item of preList.slice(maxSafety)) {
      const target = resolveSafeBackupPath(backupsDir, item.name);
      if (target && fs.existsSync(target)) {
        try { fs.unlinkSync(target); } catch (_e) { /* ignore */ }
      }
    }
  } catch (_e) { /* ignore */ }
}

function createBackupSnapshot(db, backupsDir, label = 'manual', options = {}) {
  return createZipBackupSnapshot(db, backupsDir, {
    ...options,
    label: label || 'manual'
  });
}

function readSafetyZipDbSha256(zipPath) {
  try {
    const buf = fs.readFileSync(zipPath);
    if (!isZipBuffer(buf)) return '';
    const inspected = inspectZipDirectory(buf, { tolerant: true });
    const manifestMeta = (inspected.entries || []).find((e) => !e.isDir && /(^|\/)manifest\.json$/i.test(e.name));
    if (manifestMeta) {
      const entries = readZipEntries(buf, { tolerant: true });
      const manifestEntry = entries.find((e) => !e.isDir && /(^|\/)manifest\.json$/i.test(e.name));
      if (manifestEntry && !manifestEntry.corrupt && manifestEntry.data.length > 0) {
        const parsed = JSON.parse(manifestEntry.data.toString('utf8'));
        if (parsed && typeof parsed.dbSha256 === 'string' && parsed.dbSha256) {
          return parsed.dbSha256;
        }
      }
    }
  } catch (_e) { /* fallback */ }
  return '';
}

/**
 * Creates (or reuses) a pre-restore safety ZIP package cleanly (`pre-restore-*.zip`):
 * - Always stored as a ZIP archive containing `db/magazine.db` + `db/*.json` + `manifest.json`
 * - Called ONLY after the incoming restore ZIP passes full validation
 * - Reuses an identical recent `pre-restore-*.zip` within 5 minutes (same SQLite SHA-256)
 *   to prevent flooding backups/ on repeated restore attempts
 * - Caps stored `pre-restore-*.zip` files to MAX_PRE_RESTORE_BACKUPS (2)
 */
function createSafetyPreRestoreSnapshot(db, backupsDir, options = {}) {
  const resolvedDir = path.resolve(backupsDir);
  fs.mkdirSync(resolvedDir, { recursive: true });

  const currentBuf = Buffer.isBuffer(options.liveDbBuffer) && options.liveDbBuffer.length >= 100
    ? options.liveDbBuffer
    : db.exportBuffer();
  const currentHash = crypto.createHash('sha256').update(currentBuf).digest('hex');
  const nowMs = Date.now();

  const existingPre = listBackupSnapshots(resolvedDir, { includeSubdirs: false })
    .filter((s) => s.isPrimaryDir && s.isPreRestore);
  for (const prev of existingPre) {
    const prevTime = Date.parse(prev.createdAt) || 0;
    if (nowMs - prevTime <= PRE_RESTORE_DEDUP_WINDOW_MS) {
      const prevPath = resolveSafeBackupPath(resolvedDir, prev.name);
      if (prevPath && fs.existsSync(prevPath)) {
        const prevDbHash = readSafetyZipDbSha256(prevPath);
        if (prevDbHash && prevDbHash === currentHash) {
          pruneExcessPreRestoreBackups(resolvedDir);
          return {
            ...prev,
            path: prevPath,
            dbSha256: currentHash,
            reused: true
          };
        }
      }
    }
  }

  const payload = options.livePayload || buildEstra7ahExportPayload(db);
  const nowIso = new Date().toISOString();
  const jsonBuf = Buffer.from(JSON.stringify(payload, null, 2), 'utf8');
  const announcementsJsonBuf = Buffer.from(JSON.stringify({
    format: 'alkamel-announcements-backup',
    version: payload.version,
    exportedAt: nowIso,
    popupAnnouncements: payload.popupAnnouncements,
    promoBanners: payload.promoBanners,
    settings: payload.notificationSettings
  }, null, 2), 'utf8');
  const notificationsJsonBuf = Buffer.from(JSON.stringify({
    format: 'alkamel-notifications-backup',
    version: payload.version,
    exportedAt: nowIso,
    notifications: payload.notifications,
    settings: payload.notificationSettings
  }, null, 2), 'utf8');
  const manifestBuf = Buffer.from(JSON.stringify({
    format: 'alkamel-straha-pre-restore-zip',
    version: '2.3.0',
    createdAt: nowIso,
    dbSha256: currentHash,
    dbSizeBytes: currentBuf.length,
    sectionsCount: payload.sections.length,
    itemsCount: payload.items.length
  }, null, 2), 'utf8');

  const entries = [
    { name: 'manifest.json', data: manifestBuf },
    { name: 'db/', isDir: true },
    { name: 'db/magazine.db', data: currentBuf },
    { name: 'db/estra7ah.json', data: jsonBuf },
    { name: 'db/announcements.json', data: announcementsJsonBuf },
    { name: 'db/notifications.json', data: notificationsJsonBuf }
  ];

  // Fast deflate level 1 so pre-restore safety ZIP takes milliseconds without blocking
  const zipBuffer = createZipBuffer(entries, { compressionLevel: 1 });
  const fileName = `pre-restore-${formatBackupStamp()}.zip`;
  const fullPath = resolveSafeBackupPath(resolvedDir, fileName);
  if (!fullPath) {
    throw new Error('تعذر توليد اسم ملف صالح لنسخة الأمان المضغوطة (ZIP).');
  }

  const tmpSafetyPath = `${fullPath}.tmp.${process.pid}`;
  try {
    fs.writeFileSync(tmpSafetyPath, zipBuffer);
    fs.renameSync(tmpSafetyPath, fullPath);
  } catch (writeErr) {
    try { if (fs.existsSync(tmpSafetyPath)) fs.unlinkSync(tmpSafetyPath); } catch (_e) { /* ignore */ }
    throw writeErr;
  }

  pruneOldBackups(resolvedDir);
  pruneExcessPreRestoreBackups(resolvedDir);
  const meta = classifyBackupFileName(fileName);
  return {
    name: fileName,
    extension: meta.extension,
    format: meta.format,
    formatLabel: meta.formatLabel,
    isPreRestore: meta.isPreRestore,
    path: fullPath,
    dbSha256: currentHash,
    sizeBytes: zipBuffer.length,
    createdAt: nowIso
  };
}

function deleteBackupSnapshot(backupsDir, fileName, options = {}) {
  const extraDirs = Array.isArray(options.extraDirs) ? options.extraDirs : [];
  const resolved = resolveSafeBackupPathInDirs(backupsDir, fileName, {
    extraDirs,
    sourceId: String(options.sourceId || ''),
    relPath: String(options.relPath || '')
  });
  const fullPath = resolved ? resolved.fullPath : resolveSafeBackupPath(backupsDir, fileName);
  if (!fullPath || !fs.existsSync(fullPath)) {
    throw new Error('ملف النسخة الاحتياطية غير موجود.');
  }
  fs.unlinkSync(fullPath);
  return { ok: true, name: path.basename(fullPath) };
}

function safeAll(db, sql, params = []) {
  try {
    return db.prepare(sql).all(...params);
  } catch (_e) {
    return [];
  }
}

function safeCount(db, tableName) {
  try {
    const row = db.prepare(`SELECT COUNT(*) AS cnt FROM ${tableName}`).get();
    return Number(row && row.cnt ? row.cnt : 0);
  } catch (_e) {
    return 0;
  }
}

function sanitizeImageBaseName(rawPath) {
  const base = path.posix.basename(String(rawPath || '').replace(/\\/g, '/')).trim();
  const cleaned = base
    .replace(/[\x00-\x1f<>:"/\\|?*]+/g, '_')
    .replace(/^\.+/, '')
    .trim();
  if (!cleaned || cleaned.length > 180) return '';
  if (!ALLOWED_IMAGE_EXT_RE.test(cleaned)) return '';
  return cleaned;
}

function isValidImageBuffer(fileName, buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return false;
  const ext = path.extname(fileName).toLowerCase();
  if (ext === '.png') {
    return buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
  }
  if (ext === '.jpg' || ext === '.jpeg') {
    return buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  }
  if (ext === '.gif') {
    const hdr = buf.subarray(0, 6).toString('ascii');
    return hdr === 'GIF87a' || hdr === 'GIF89a';
  }
  if (ext === '.webp') {
    return buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP';
  }
  if (ext === '.bmp') {
    return buf[0] === 0x42 && buf[1] === 0x4d;
  }
  if (ext === '.ico') {
    return buf.readUInt16LE(0) === 0 && buf.readUInt16LE(2) === 1;
  }
  if (ext === '.svg') {
    const sample = buf.subarray(0, Math.min(buf.length, 512)).toString('utf8').toLowerCase();
    return sample.includes('<svg') && !sample.includes('<script');
  }
  if (ext === '.avif') {
    return buf.length >= 12 && buf.subarray(4, 8).toString('ascii') === 'ftyp';
  }
  return false;
}

function collectDirectoryImages(dirPath, zipFolderPrefix) {
  const items = [];
  if (!dirPath || !fs.existsSync(dirPath)) return items;
  let entries;
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch (_e) {
    return items;
  }
  for (const dirent of entries) {
    if (!dirent.isFile()) continue;
    const safeName = sanitizeImageBaseName(dirent.name);
    if (!safeName) continue;
    const full = path.join(dirPath, dirent.name);
    try {
      const data = fs.readFileSync(full);
      if (data.length === 0 || !isValidImageBuffer(safeName, data)) continue;
      items.push({
        name: `${zipFolderPrefix}/${safeName}`,
        baseName: safeName,
        data
      });
    } catch (_e) {
      // Skip unreadable file
    }
  }
  return items;
}

function buildEstra7ahExportPayload(db) {
  const rawSettings = safeAll(db, 'SELECT key, value FROM app_settings ORDER BY key ASC');
  const settings = {};
  for (const row of rawSettings) {
    const key = String(row.key || '').trim();
    if (!key) continue;
    if (/secret|token|password|hash|key/i.test(key) && !SAFE_SETTINGS_ALLOWLIST.has(key)) continue;
    settings[key] = row.value;
  }

  const notificationSettings = {};
  for (const k of NOTIFICATION_SETTING_KEYS) {
    if (Object.prototype.hasOwnProperty.call(settings, k)) {
      notificationSettings[k] = settings[k];
    }
  }

  const sections = safeAll(db, 'SELECT * FROM sections ORDER BY sort_order ASC, id ASC').map((sec) => ({
    ...sec,
    image: sec.poster_path ? path.posix.basename(String(sec.poster_path).replace(/\\/g, '/')) : ''
  }));
  const libraryPaths = safeAll(db, 'SELECT * FROM library_paths ORDER BY id ASC');
  const items = safeAll(db, 'SELECT * FROM library_items ORDER BY section_id ASC, id ASC').map((it) => ({
    ...it,
    image: it.custom_poster_path ? path.posix.basename(String(it.custom_poster_path).replace(/\\/g, '/')) : ''
  }));
  const liveChannels = safeAll(db, 'SELECT * FROM live_channels ORDER BY id ASC');
  const newsItems = safeAll(db, 'SELECT * FROM news_items ORDER BY id ASC');
  const popupAnnouncements = safeAll(db, 'SELECT * FROM popup_announcements ORDER BY id ASC').map((ann) => ({
    ...ann,
    image: ann.image_path ? path.posix.basename(String(ann.image_path).replace(/\\/g, '/')) : ''
  }));
  const promoBanners = safeAll(db, 'SELECT * FROM promo_banner_slides ORDER BY sort_order ASC, id ASC').map((slide) => ({
    ...slide,
    image: slide.image_path ? path.posix.basename(String(slide.image_path).replace(/\\/g, '/')) : ''
  }));
  const notifications = safeAll(db, 'SELECT * FROM notifications ORDER BY id ASC');

  const totalSectionViews = sections.reduce((sum, s) => sum + (Number(s.views) || 0), 0);
  const totalItemViews = items.reduce((sum, it) => sum + (Number(it.views) || 0), 0);

  return {
    format: 'alkamel-straha-backup',
    version: '2.2.0',
    appName: 'استراحة الكامل',
    exportedAt: new Date().toISOString(),
    settings,
    notificationSettings,
    sections,
    libraryPaths,
    items,
    liveChannels,
    newsItems,
    popupAnnouncements,
    promoBanners,
    notifications,
    counters: {
      sectionsCount: sections.length,
      itemsCount: items.length,
      liveChannelsCount: liveChannels.length,
      newsItemsCount: newsItems.length,
      popupAnnouncementsCount: popupAnnouncements.length,
      promoBannersCount: promoBanners.length,
      notificationsCount: notifications.length,
      totalSectionViews,
      totalItemViews
    }
  };
}

/**
 * Exports a portable ZIP backup bundle:
 *  - db/estra7ah.json (complete unified database export including notifications, announcements & promo banners)
 *  - db/announcements.json (dedicated popup announcements, promo banners & promo settings)
 *  - db/notifications.json (dedicated admin notifications & notification settings)
 *  - SecsImag/ (section & poster images)
 *  - ExtsImage/ (extension/extra/avatar images)
 *  - announcements/ (uploaded popup announcement images)
 *  - banners/ (uploaded rotating promo banner slider images)
 * Named: Alkamel-Straha-Backup-YYYY-MM-DD-<timestamp>.zip
 */
function createZipBackupSnapshot(db, backupsDir, options = {}) {
  const resolvedDir = path.resolve(backupsDir);
  fs.mkdirSync(resolvedDir, { recursive: true });
  db.persist(true);

  const includeImages = options.includeImages !== false;
  const postersDir = options.postersDir ? path.resolve(options.postersDir) : '';
  const uploadsDir = options.uploadsDir ? path.resolve(options.uploadsDir) : (postersDir ? path.dirname(postersDir) : '');
  const announcementsDir = options.announcementsDir
    ? path.resolve(options.announcementsDir)
    : (uploadsDir ? path.join(uploadsDir, 'announcements') : '');
  const bannersDir = options.bannersDir
    ? path.resolve(options.bannersDir)
    : (uploadsDir ? path.join(uploadsDir, 'banners') : '');

  const liveDbBuf = db.exportBuffer();
  const dbSha256 = crypto.createHash('sha256').update(liveDbBuf).digest('hex');
  const payload = buildEstra7ahExportPayload(db);
  const jsonBuf = Buffer.from(JSON.stringify(payload, null, 2), 'utf8');
  const announcementsJsonBuf = Buffer.from(JSON.stringify({
    format: 'alkamel-announcements-backup',
    version: payload.version,
    exportedAt: payload.exportedAt,
    popupAnnouncements: payload.popupAnnouncements,
    promoBanners: payload.promoBanners,
    settings: payload.notificationSettings
  }, null, 2), 'utf8');
  const notificationsJsonBuf = Buffer.from(JSON.stringify({
    format: 'alkamel-notifications-backup',
    version: payload.version,
    exportedAt: payload.exportedAt,
    notifications: payload.notifications,
    settings: payload.notificationSettings
  }, null, 2), 'utf8');
  const manifestBuf = Buffer.from(JSON.stringify({
    format: 'alkamel-straha-zip-backup',
    version: '2.3.0',
    exportedAt: payload.exportedAt,
    includesSqliteDb: true,
    includesImages: includeImages,
    dbSha256,
    dbSizeBytes: liveDbBuf.length
  }, null, 2), 'utf8');

  const secsImages = includeImages ? collectDirectoryImages(postersDir, 'SecsImag') : [];
  const announcementImages = includeImages ? collectDirectoryImages(announcementsDir, 'announcements') : [];
  const bannerImages = includeImages ? collectDirectoryImages(bannersDir, 'banners') : [];
  const extsImages = [];
  const seenExts = new Set();

  if (includeImages && uploadsDir) {
    const extDirs = [
      path.join(uploadsDir, 'exts'),
      path.join(uploadsDir, 'avatars')
    ];
    for (const dir of extDirs) {
      for (const img of collectDirectoryImages(dir, 'ExtsImage')) {
        const lower = img.baseName.toLowerCase();
        if (seenExts.has(lower)) continue;
        seenExts.add(lower);
        extsImages.push(img);
      }
    }
  }

  const entries = [
    { name: 'manifest.json', data: manifestBuf },
    { name: 'db/', isDir: true },
    { name: 'db/magazine.db', data: liveDbBuf },
    { name: 'db/estra7ah.json', data: jsonBuf },
    { name: 'db/announcements.json', data: announcementsJsonBuf },
    { name: 'db/notifications.json', data: notificationsJsonBuf },
    { name: 'SecsImag/', isDir: true },
    ...secsImages.map((img) => ({ name: img.name, data: img.data })),
    { name: 'ExtsImage/', isDir: true },
    ...extsImages.map((img) => ({ name: img.name, data: img.data })),
    { name: 'announcements/', isDir: true },
    ...announcementImages.map((img) => ({ name: img.name, data: img.data })),
    { name: 'banners/', isDir: true },
    ...bannerImages.map((img) => ({ name: img.name, data: img.data }))
  ];

  const compressionLevel = Number.isInteger(options.compressionLevel) ? options.compressionLevel : 4;
  const zipBuffer = createZipBuffer(entries, { compressionLevel });
  const now = new Date();
  const stampId = Date.now();
  const rawLabel = String(options.label || '').trim();
  const labelPart = rawLabel && rawLabel.toLowerCase() !== 'manual'
    ? `${sanitizeBackupLabel(rawLabel)}-${stampId}`
    : String(stampId);
  const fileName = `Alkamel-Straha-Backup-${formatDateOnly(now)}-${labelPart}.zip`;
  const fullPath = resolveSafeBackupPath(resolvedDir, fileName);
  if (!fullPath) {
    throw new Error('تعذر توليد اسم ملف صالح للنسخة الاحتياطية المضغوطة.');
  }

  const tmpZipPath = `${fullPath}.tmp.${process.pid}`;
  try {
    fs.writeFileSync(tmpZipPath, zipBuffer);
    fs.renameSync(tmpZipPath, fullPath);
  } catch (writeErr) {
    try { if (fs.existsSync(tmpZipPath)) fs.unlinkSync(tmpZipPath); } catch (_e) { /* ignore */ }
    throw writeErr;
  }
  pruneOldBackups(resolvedDir);

  const meta = classifyBackupFileName(fileName);
  return {
    name: fileName,
    extension: meta.extension,
    format: meta.format,
    formatLabel: meta.formatLabel,
    isPreRestore: meta.isPreRestore,
    path: fullPath,
    sizeBytes: zipBuffer.length,
    createdAt: now.toISOString(),
    stats: {
      sectionsCount: payload.sections.length,
      itemsCount: payload.items.length,
      liveChannelsCount: payload.liveChannels.length,
      newsItemsCount: payload.newsItems.length,
      popupAnnouncementsCount: payload.popupAnnouncements.length,
      promoBannersCount: payload.promoBanners.length,
      notificationsCount: payload.notifications.length,
      secsImagesCount: secsImages.length,
      extsImagesCount: extsImages.length,
      announcementImagesCount: announcementImages.length,
      bannerImagesCount: bannerImages.length
    }
  };
}

function parseEstra7ahJsonBuffer(rawBuf) {
  const text = rawBuf.toString('utf8').replace(/^\uFEFF/, '').trim();
  if (!text) {
    throw new Error('ملف db/estra7ah.json فارغ.');
  }
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object') return parsed;
    throw new Error('بنية JSON غير صالحة.');
  } catch (_jsonErr) {
    // Fallback: tolerate NeDB / NDJSON line-delimited JSON exports from legacy managers
    const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const docs = [];
    for (const line of lines) {
      try {
        const obj = JSON.parse(line);
        if (obj && typeof obj === 'object') docs.push(obj);
      } catch (_lineErr) {
        // ignore unparseable line
      }
    }
    if (docs.length > 0) {
      return { _ndjsonDocs: docs };
    }
    throw new Error('تعذر قراءة db/estra7ah.json (تنسيق JSON غير سليم).');
  }
}

function normalizeTextNorm(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[\u064b-\u065f\u0670]/g, '')
    .replace(/[أإآ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/\s+/g, ' ')
    .trim();
}

// Case-insensitive property accessor cache per object
const ciMapCache = new WeakMap();
function getLowerKeyMap(obj) {
  if (!obj || typeof obj !== 'object') return null;
  let map = ciMapCache.get(obj);
  if (!map) {
    map = new Map();
    for (const key of Object.keys(obj)) {
      const low = key.toLowerCase();
      if (!map.has(low)) map.set(low, obj[key]);
    }
    ciMapCache.set(obj, map);
  }
  return map;
}

function getPropCI(obj, key) {
  if (!obj || typeof obj !== 'object') return undefined;
  if (Object.prototype.hasOwnProperty.call(obj, key)) return obj[key];
  const map = getLowerKeyMap(obj);
  return map ? map.get(String(key).toLowerCase()) : undefined;
}

function pickFirstValue(obj, keys) {
  if (!obj || typeof obj !== 'object') return undefined;
  for (const k of keys) {
    const v = getPropCI(obj, k);
    if (v !== undefined && v !== null && v !== '') return v;
  }
  return undefined;
}

function pickFirstString(obj, keys, fallback = '') {
  if (!obj || typeof obj !== 'object') return fallback;
  for (const k of keys) {
    const v = getPropCI(obj, k);
    if (typeof v === 'string' && v.trim()) return v.trim();
    if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  }
  return fallback;
}

function pickFirstNumber(obj, keys, fallback = 0) {
  if (!obj || typeof obj !== 'object') return fallback;
  for (const k of keys) {
    const v = getPropCI(obj, k);
    if (v === undefined || v === null || v === '') continue;
    const n = Number(v);
    if (Number.isFinite(n)) return Math.trunc(n);
  }
  return fallback;
}

function pickFirstBool(obj, keys, fallback = false) {
  if (!obj || typeof obj !== 'object') return fallback;
  for (const k of keys) {
    const v = getPropCI(obj, k);
    if (typeof v === 'boolean') return v;
    if (typeof v === 'number') return v !== 0;
    if (typeof v === 'string') {
      const low = v.trim().toLowerCase();
      if (low === 'true' || low === '1' || low === 'yes' || low === 'on' || low === 'active') return true;
      if (low === 'false' || low === '0' || low === 'no' || low === 'off' || low === 'inactive') return false;
    }
  }
  return fallback;
}

function resolveMatchedPosterFileName(rawPoster, copiedImageMap, fallbackKeys = []) {
  const tryMatchToken = (token) => {
    let raw = String(token || '').trim();
    if (!raw || /^https?:\/\//i.test(raw)) return '';
    raw = raw.split(/[?#]/)[0].trim();
    try {
      raw = decodeURIComponent(raw);
    } catch (_e) { /* keep raw */ }
    const base = path.posix.basename(raw.replace(/\\/g, '/')).trim();
    if (!base) return '';
    const lowerBase = base.toLowerCase();
    const exact = copiedImageMap.get(lowerBase);
    if (exact) return exact;

    const stem = lowerBase.replace(/\.[^.]+$/, '');
    const normStem = normalizeTextNorm(stem);
    if (stem) {
      for (const [k, saved] of copiedImageMap.entries()) {
        const kStem = k.replace(/\.[^.]+$/, '');
        if (kStem === stem || (normStem && normalizeTextNorm(kStem) === normStem)) {
          return saved;
        }
      }
    }
    return '';
  };

  const primary = tryMatchToken(rawPoster);
  if (primary) return primary;

  for (const fk of fallbackKeys) {
    const matched = tryMatchToken(fk);
    if (matched) return matched;
  }

  return rawPoster && !/^https?:\/\//i.test(String(rawPoster))
    ? sanitizeImageBaseName(String(rawPoster).split(/[?#]/)[0])
    : '';
}

function normalizeScanPathsJson(sec) {
  const rawJson = getPropCI(sec, 'scan_paths_json');
  if (typeof rawJson === 'string' && rawJson.trim()) {
    try {
      const parsed = JSON.parse(rawJson);
      if (Array.isArray(parsed)) return JSON.stringify(parsed.map((p) => String(p || '').trim()).filter(Boolean));
    } catch (_e) { /* fallthrough */ }
  }
  const arrCandidate = pickFirstValue(sec, ['scanPaths', 'scan_paths', 'paths', 'folders', 'dirs', 'directories', 'sources']);
  if (Array.isArray(arrCandidate)) {
    const cleaned = arrCandidate
      .map((p) => (typeof p === 'string' ? p.trim() : pickFirstString(p, ['disk_path', 'diskPath', 'path', 'dir', 'folder'], '')))
      .filter((p) => p && !/^https?:\/\//i.test(p));
    if (cleaned.length > 0) return JSON.stringify(cleaned);
  }
  const singlePath = pickFirstString(sec, [
    'diskPath', 'disk_path', 'secPath', 'sec_path', 'folderPath', 'folder_path',
    'dirPath', 'dir_path', 'directory', 'rootPath', 'root_path', 'sourcePath',
    'localPath', 'folder', 'dir', 'path', 'location', 'المسار', 'مسار'
  ], '');
  if (singlePath && !/^https?:\/\//i.test(singlePath)) {
    return JSON.stringify([singlePath]);
  }
  return '[]';
}

const SECTION_COLLECTION_KEYS = new Set([
  'sections', 'section', 'secs', 'sec', 'mainsections', 'mainsecs', 'mainsec', 'main_secs', 'main_sections',
  'subsections', 'subsecs', 'subsec', 'sub_sections', 'sub_secs', 'subfolders', 'sub_folders', 'subs',
  'categories', 'category', 'cats', 'cat', 'departments', 'department',
  'folders', 'folder', 'menus', 'menu', 'mainmenu', 'main_menu', 'tabs', 'groups', 'catalogs',
  'seclist', 'sec_list', 'sectionslist', 'sections_list', 'allsecs', 'allsections', 'all_secs', 'all_sections',
  'mysecs', 'mysections', 'homesections', 'home_sections', 'blocks', 'tiles', 'buttons', 'tree',
  'أقسام', 'الاقسام', 'الأقسام', 'تصنيفات', 'التصنيفات', 'مجلدات', 'المجلدات'
]);

const AMBIGUOUS_COLLECTION_KEYS = new Set([
  'cards', 'contents', 'content', 'list', 'records', 'entries', 'paths', 'dirs', 'directories', 'roots', 'programs'
]);

const ITEM_COLLECTION_KEYS = new Set([
  'items', 'item', 'library_items', 'libraryitems', 'movies', 'movie',
  'series', 'videos', 'video', 'files', 'file', 'media', 'posts', 'links',
  'articles', 'audio', 'downloads', 'books', 'episodes',
  'عناصر', 'العناصر', 'محتوى', 'المحتوى', 'افلام', 'أفلام'
]);

const EXT_COLLECTION_KEYS = new Set([
  'exts', 'ext', 'extensions', 'extension', 'extras', 'extra',
  'apps', 'games', 'widgets', 'shortcuts', 'services', 'addons',
  'plugins', 'external', 'externals', 'extlist', 'ext_list',
  'إضافات', 'الاضافات', 'الإضافات'
]);

const LIVE_COLLECTION_KEYS = new Set([
  'livechannels', 'live_channels', 'live', 'channels', 'tv', 'iptv', 'streams', 'broadcasts', 'قنوات', 'البث'
]);

const NEWS_COLLECTION_KEYS = new Set([
  'newsitems', 'news_items', 'news', 'announcements', 'ticker', 'alerts', 'notices', 'messages',
  'أخبار', 'الاخبار', 'الأخبار', 'اعلانات', 'إعلانات'
]);

const LIBRARY_PATH_KEYS = new Set([
  'librarypaths', 'library_paths', 'drives', 'scanpaths', 'scan_paths', 'المسارات'
]);

const POPUP_ANNOUNCEMENT_KEYS = new Set([
  'popupannouncements', 'popup_announcements', 'popups'
]);

const PROMO_BANNER_KEYS = new Set([
  'promobanners', 'promo_banners', 'promo_banner_slides', 'promobannerslides', 'bannerslides', 'banner_slides'
]);

const NOTIFICATION_KEYS = new Set([
  'notifications', 'admin_notifications', 'adminnotifications'
]);

const SETTINGS_KEYS = new Set([
  'settings', 'app_settings', 'appsettings', 'config', 'configuration', 'options', 'site', 'info', 'general', 'preferences',
  'notificationsettings', 'notification_settings', 'promosettings', 'promo_settings',
  'اعدادات', 'الإعدادات'
]);

const SKIP_SUBTREE_KEYS = new Set([
  'users', 'admins', 'sessions', 'tokens', 'logs', 'activity', 'activity_logs', 'audit',
  'watch_history', 'watchhistory', 'favorites', 'chat', 'chat_messages',
  'reports', 'stats', 'statistics', 'analytics', 'meta', 'metadata', 'schema', 'version', 'migrations'
]);

const MEDIA_OR_DOC_FILE_EXT_RE = /\.(mp4|mkv|webm|avi|mov|flv|wmv|m4v|ogv|mpg|mpeg|3gp|ts|m2ts|rm|rmvb|mp3|wav|ogg|m4a|flac|aac|wma|opus|pdf|zip|rar|7z|tar|gz|apk|exe|msi|iso|dmg|jpg|jpeg|png|webp|gif|bmp|svg|txt|rtf|doc|docx|xls|xlsx|ppt|pptx|epub|srt|vtt|ass)$/i;

function isFuzzySectionCollectionKey(keyLower) {
  if (!keyLower) return false;
  if (SECTION_COLLECTION_KEYS.has(keyLower)) return true;
  if (/security|secret|second|access|perm|user|log|stat|view|count|img|image|icon/.test(keyLower)) return false;
  return /(^|_)(sec|secs|section|sections|subsec|subsecs|cat|cats|categ|folder|folders|menu|dept|قسم|اقسام|أقسام|مجلد|تصنيف)/.test(keyLower);
}

function extractCollectionEntries(val) {
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if ((trimmed.startsWith('[') && trimmed.endsWith(']')) || (trimmed.startsWith('{') && trimmed.endsWith('}'))) {
      try {
        return extractCollectionEntries(JSON.parse(trimmed));
      } catch (_e) {
        return [];
      }
    }
    return [];
  }
  if (Array.isArray(val)) {
    return val.filter((v) => v && typeof v === 'object');
  }
  if (val && typeof val === 'object') {
    // Handle LokiJS / wrapper object `{ data: [...] }` or `{ rows: [...] }` or `{ list: [...] }`
    const innerArr = pickFirstValue(val, ['data', 'rows', 'list', 'items', 'records', 'docs']);
    if (Array.isArray(innerArr)) {
      return innerArr.filter((v) => v && typeof v === 'object');
    }
    const entries = [];
    for (const [idKey, item] of Object.entries(val)) {
      if (item && typeof item === 'object' && !Array.isArray(item)) {
        const existingId = pickFirstValue(item, ['id', '_id', 'secId', 'sec_id', 'subSecId', 'sub_sec_id', 'folderId', 'catId', 'extId', 'ext_id']);
        entries.push(existingId !== undefined ? item : { id: idKey, ...item });
      }
    }
    return entries;
  }
  return [];
}

function matchesImageHint(rawValue, hintImages, hintStems) {
  if (!rawValue || (!hintImages && !hintStems)) return false;
  let cleaned = String(rawValue).trim().split(/[?#]/)[0];
  try { cleaned = decodeURIComponent(cleaned); } catch (_e) { /* keep */ }
  const base = path.posix.basename(cleaned.replace(/\\/g, '/')).toLowerCase();
  if (!base) return false;
  if (hintImages && hintImages.has(base)) return true;
  const stem = base.replace(/\.[^.]+$/, '');
  if (hintStems && stem && (hintStems.has(stem) || hintStems.has(normalizeTextNorm(stem)))) return true;
  return false;
}

function isLikelyDirectoryPath(p) {
  const s = String(p || '').trim();
  if (!s || /^https?:\/\//i.test(s)) return false;
  if (MEDIA_OR_DOC_FILE_EXT_RE.test(s)) return false;
  return /^[a-zA-Z]:[\\/]/.test(s) || s.includes('\\') || s.includes('/') || s.length > 0;
}

function classifyHeuristicRecord(rec, imageHintSets = {}) {
  if (!rec || typeof rec !== 'object' || Array.isArray(rec)) return null;
  const keys = Object.keys(rec).map((k) => k.toLowerCase());
  const keySet = new Set(keys);

  // Skip obvious user/session/log/metadata/settings objects
  if (
    keySet.has('password_hash') || keySet.has('password') ||
    keySet.has('token_hash') || keySet.has('session_token') ||
    keySet.has('jwt') || keySet.has('role') && keySet.has('username')
  ) {
    return null;
  }

  const label = pickFirstString(rec, [
    'name', 'title', 'secName', 'sec_name', 'secTitle', 'sec_title',
    'subSecName', 'sub_sec_name', 'subName', 'sub_name', 'catName', 'cat_name', 'folderName', 'folder_name',
    'extName', 'ext_name', 'extTitle', 'ext_title', 'arabicName', 'arName',
    'displayName', 'label', 'text', 'caption', 'heading', 'الاسم', 'العنوان', 'اسم_القسم'
  ], '');
  if (!label) return null;

  const streamUrl = pickFirstString(rec, ['stream_url', 'streamUrl', 'm3u8', 'rtmp', 'liveUrl'], '');
  if (streamUrl || /\.(m3u8|ts)(\?|$)/i.test(pickFirstString(rec, ['url', 'link', 'src'], ''))) {
    return 'live';
  }

  const posterRaw = pickFirstString(rec, [
    'poster_path', 'posterPath', 'poster', 'image', 'img',
    'secImage', 'sec_image', 'secImg', 'sec_img',
    'subSecImage', 'sub_sec_image', 'subSecImg', 'sub_sec_img',
    'extImage', 'ext_image', 'extImg', 'ext_img',
    'imageName', 'imgName', 'imagePath', 'imgPath',
    'photo', 'pic', 'picture', 'cover', 'thumb', 'thumbnail', 'logo', 'bg'
  ], '');
  const rawId = pickFirstValue(rec, ['id', '_id', 'secId', 'sec_id', 'subSecId', 'folderId', 'catId']);

  const matchesExtImage = matchesImageHint(posterRaw, imageHintSets.extsImages, imageHintSets.extsStems);
  const matchesSecImage =
    matchesImageHint(posterRaw, imageHintSets.secsImages, imageHintSets.secsStems) ||
    (rawId !== undefined && matchesImageHint(String(rawId), imageHintSets.secsImages, imageHintSets.secsStems)) ||
    matchesImageHint(label, imageHintSets.secsImages, imageHintSets.secsStems);

  if (
    keySet.has('extname') || keySet.has('ext_name') || keySet.has('extimage') || keySet.has('ext_image') ||
    keySet.has('exturl') || keySet.has('ext_url') || matchesExtImage
  ) {
    return 'ext';
  }

  // Explicit item-only indicators (belongs to an existing section OR carries a concrete media/document file)
  const hasExplicitSectionRef = pickFirstValue(rec, [
    'section_id', 'sectionId', 'sec_id', 'secId', 'category_id', 'categoryId', 'cat_id', 'catId'
  ]) !== undefined && !(keySet.has('secname') || keySet.has('sec_name') || keySet.has('subsections') || keySet.has('subsecs') || keySet.has('subfolders') || keySet.has('children'));

  const diskOrFilePath = pickFirstString(rec, [
    'full_path', 'fullPath', 'filePath', 'file_path', 'diskPath', 'disk_path',
    'secPath', 'sec_path', 'folderPath', 'folder_path', 'dirPath', 'dir_path',
    'directory', 'rootPath', 'localPath', 'path', 'folder', 'dir', 'location'
  ], '');
  const hasMediaFileExtension = Boolean(diskOrFilePath && MEDIA_OR_DOC_FILE_EXT_RE.test(diskOrFilePath));

  if (
    keySet.has('secname') || keySet.has('sec_name') || keySet.has('sectitle') || keySet.has('sec_title') ||
    keySet.has('subsecname') || keySet.has('sub_sec_name') || keySet.has('catname') || keySet.has('foldername') ||
    keySet.has('secimage') || keySet.has('sec_image') || keySet.has('secimg') ||
    keySet.has('secpath') || keySet.has('sec_path') ||
    keySet.has('section_type') || keySet.has('sectiontype') || keySet.has('sectype') ||
    keySet.has('scan_paths_json') || keySet.has('scanpaths') || keySet.has('scan_paths') ||
    Array.isArray(getPropCI(rec, 'paths')) ||
    keySet.has('subsections') || keySet.has('subsecs') || keySet.has('subfolders') || keySet.has('sub_folders') ||
    keySet.has('children') || keySet.has('childs') || keySet.has('mainsec') || keySet.has('parent_id') || keySet.has('parentid') ||
    matchesSecImage
  ) {
    return 'section';
  }

  if (hasMediaFileExtension || keySet.has('article_body') || keySet.has('articlebody')) {
    return 'item';
  }

  if (hasExplicitSectionRef) {
    return 'item';
  }

  // Directory path without media file extension (including plain `path: "H:\\افلام"`) => SECTION!
  if (diskOrFilePath && isLikelyDirectoryPath(diskOrFilePath)) {
    return 'section';
  }

  const rawType = pickFirstString(rec, ['type', 'kind'], '').toLowerCase();
  if (['main', 'sub', 'folder', 'dir', 'directory', 'section', 'sec', 'category', 'cat', 'movies', 'series', 'apps', 'audio', 'gallery', 'mixed'].includes(rawType)) {
    return 'section';
  }

  const hasUrl = Boolean(pickFirstString(rec, ['external_url', 'externalUrl', 'url', 'link', 'href'], ''));
  if (hasUrl) {
    return posterRaw ? 'section' : 'item';
  }

  if (posterRaw) return 'section';
  return null;
}

function shouldTreatListAsSections(list, imageHintSets) {
  if (!Array.isArray(list) || list.length === 0) return false;
  let sectionVotes = 0;
  let itemVotes = 0;
  for (const rec of list) {
    const k = classifyHeuristicRecord(rec, imageHintSets);
    if (k === 'section') sectionVotes++;
    else if (k === 'item') itemVotes++;
  }
  return sectionVotes > 0 && sectionVotes >= itemVotes;
}

function normalizeIncomingPayload(parsed, imageHintSets = {}) {
  const out = {
    settings: {},
    sections: [],
    libraryPaths: [],
    items: [],
    liveChannels: [],
    newsItems: [],
    extensions: [],
    popupAnnouncements: [],
    promoBanners: [],
    notifications: [],
    hasPopupAnnouncements: false,
    hasPromoBanners: false,
    hasNotifications: false,
    detectedTopKeys: parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? Object.keys(parsed).slice(0, 25)
      : []
  };

  if (!parsed || typeof parsed !== 'object') return out;

  if (Array.isArray(parsed)) {
    for (const rec of parsed) {
      if (!rec || typeof rec !== 'object') continue;
      const kind = classifyHeuristicRecord(rec, imageHintSets);
      if (kind === 'live') out.liveChannels.push(rec);
      else if (kind === 'ext') out.extensions.push(rec);
      else if (kind === 'item') out.items.push(rec);
      else if (kind === 'section' || pickFirstString(rec, ['name', 'title', 'secName', 'label', 'الاسم', 'العنوان'], '')) {
        out.sections.push(rec);
      }
    }
  } else if (Array.isArray(parsed._ndjsonDocs)) {
    for (const doc of parsed._ndjsonDocs) {
      if (!doc || typeof doc !== 'object') continue;
      const kindStr = pickFirstString(doc, ['_collection', 'collection', '_type', 'table', 'kind', 'docType', 'type'], '').toLowerCase();
      if (kindStr.includes('user') || kindStr.includes('session') || kindStr.includes('log') || kindStr.includes('audit')) {
        continue;
      }
      if (kindStr.includes('setting') || kindStr.includes('config')) {
        const k = pickFirstString(doc, ['key', 'name'], '');
        const v = getPropCI(doc, 'value');
        if (k && v !== undefined) out.settings[k] = v;
        continue;
      }
      if (kindStr.includes('sec') || kindStr.includes('cat') || kindStr.includes('folder') || getPropCI(doc, 'secName') || getPropCI(doc, 'scan_paths_json')) {
        out.sections.push(doc);
      } else if (kindStr.includes('live') || getPropCI(doc, 'stream_url') || getPropCI(doc, 'streamUrl')) {
        out.liveChannels.push(doc);
      } else if (kindStr.includes('news') || kindStr.includes('announc')) {
        out.newsItems.push(doc);
      } else if (kindStr.includes('ext')) {
        out.extensions.push(doc);
      } else {
        const h = classifyHeuristicRecord(doc, imageHintSets);
        if (h === 'section') out.sections.push(doc);
        else if (h === 'ext') out.extensions.push(doc);
        else if (h === 'live') out.liveChannels.push(doc);
        else if (h === 'item') out.items.push(doc);
        else if (pickFirstString(doc, ['name', 'title', 'label', 'الاسم', 'العنوان'], '')) {
          out.sections.push(doc);
        }
      }
    }
  } else {
    const visitedObjects = new WeakSet();
    const consumedContainers = new WeakSet();

    const routeNamedCollection = (rawName, val, markAsSub = false) => {
      const keyLower = String(rawName || '').trim().toLowerCase();
      if (!keyLower || val === null || val === undefined) return false;
      if (SKIP_SUBTREE_KEYS.has(keyLower)) {
        if (val && typeof val === 'object') consumedContainers.add(val);
        return true;
      }

      if (SETTINGS_KEYS.has(keyLower)) {
        if (Array.isArray(val)) {
          for (const row of val) {
            if (row && typeof row === 'object') {
              const k = pickFirstString(row, ['key', 'name', 'setting'], '');
              const v = getPropCI(row, 'value');
              if (k && v !== undefined) out.settings[k] = v;
            }
          }
        } else if (typeof val === 'object') {
          Object.assign(out.settings, val);
        }
        if (val && typeof val === 'object') consumedContainers.add(val);
        return true;
      }

      if (isFuzzySectionCollectionKey(keyLower)) {
        const list = extractCollectionEntries(val);
        if (list.length > 0) {
          const isSubKey = markAsSub || keyLower.includes('sub');
          for (const entry of list) {
            out.sections.push(isSubKey ? { ...entry, __isSubSectionHint: true } : entry);
          }
          if (val && typeof val === 'object') consumedContainers.add(val);
          return true;
        }
        return false;
      }

      if (AMBIGUOUS_COLLECTION_KEYS.has(keyLower)) {
        const list = extractCollectionEntries(val);
        if (list.length > 0) {
          if (shouldTreatListAsSections(list, imageHintSets)) {
            for (const entry of list) out.sections.push(entry);
          } else if (keyLower === 'paths' || keyLower === 'dirs' || keyLower === 'directories' || keyLower === 'roots') {
            for (const entry of list) out.libraryPaths.push(entry);
          } else {
            for (const entry of list) out.items.push(entry);
          }
          if (val && typeof val === 'object') consumedContainers.add(val);
          return true;
        }
        return false;
      }

      if (LIBRARY_PATH_KEYS.has(keyLower)) {
        const list = extractCollectionEntries(val);
        if (shouldTreatListAsSections(list, imageHintSets)) {
          for (const entry of list) out.sections.push(entry);
        } else {
          for (const entry of list) out.libraryPaths.push(entry);
        }
        if (val && typeof val === 'object') consumedContainers.add(val);
        return true;
      }

      if (EXT_COLLECTION_KEYS.has(keyLower)) {
        const list = extractCollectionEntries(val);
        for (const entry of list) out.extensions.push(entry);
        if (val && typeof val === 'object') consumedContainers.add(val);
        return true;
      }

      if (ITEM_COLLECTION_KEYS.has(keyLower)) {
        const list = extractCollectionEntries(val);
        for (const entry of list) out.items.push(entry);
        if (val && typeof val === 'object') consumedContainers.add(val);
        return true;
      }

      if (LIVE_COLLECTION_KEYS.has(keyLower)) {
        const list = extractCollectionEntries(val);
        for (const entry of list) out.liveChannels.push(entry);
        if (val && typeof val === 'object') consumedContainers.add(val);
        return true;
      }

      if (POPUP_ANNOUNCEMENT_KEYS.has(keyLower)) {
        const list = extractCollectionEntries(val);
        out.hasPopupAnnouncements = true;
        for (const entry of list) out.popupAnnouncements.push(entry);
        if (val && typeof val === 'object') consumedContainers.add(val);
        return true;
      }

      if (PROMO_BANNER_KEYS.has(keyLower)) {
        const list = extractCollectionEntries(val);
        out.hasPromoBanners = true;
        for (const entry of list) out.promoBanners.push(entry);
        if (val && typeof val === 'object') consumedContainers.add(val);
        return true;
      }

      if (NOTIFICATION_KEYS.has(keyLower)) {
        const list = extractCollectionEntries(val);
        out.hasNotifications = true;
        for (const entry of list) out.notifications.push(entry);
        if (val && typeof val === 'object') consumedContainers.add(val);
        return true;
      }

      if (NEWS_COLLECTION_KEYS.has(keyLower)) {
        const list = extractCollectionEntries(val);
        for (const entry of list) out.newsItems.push(entry);
        if (val && typeof val === 'object') consumedContainers.add(val);
        return true;
      }

      return false;
    };

    const inspectObject = (obj, depth = 0) => {
      if (!obj || typeof obj !== 'object' || Array.isArray(obj) || depth > 6) return;
      if (visitedObjects.has(obj) || consumedContainers.has(obj)) return;
      visitedObjects.add(obj);

      const siteName = pickFirstString(obj, ['siteName', 'siteTitle', 'site_name', 'appName'], '');
      if (siteName && !out.settings.site_name) out.settings.site_name = siteName;

      // Support LokiJS `{ collections: [ { name: '...', data: [...] } ] }` and `{ tables: [ { name, rows } ] }`
      for (const containerKey of ['collections', 'tables']) {
        const arr = getPropCI(obj, containerKey);
        if (Array.isArray(arr)) {
          consumedContainers.add(arr);
          for (const col of arr) {
            if (!col || typeof col !== 'object') continue;
            const colName = pickFirstString(col, ['name', 'table', 'collection', 'key'], '');
            const colData = pickFirstValue(col, ['data', 'rows', 'items', 'records', 'docs']);
            if (colName && colData !== undefined) {
              routeNamedCollection(colName, colData);
            }
          }
        }
      }

      for (const [k, v] of Object.entries(obj)) {
        const low = k.toLowerCase();
        if (low === 'collections' || low === 'tables') {
          if (v && typeof v === 'object' && !Array.isArray(v)) {
            inspectObject(v, depth + 1);
          }
          continue;
        }
        if (routeNamedCollection(k, v)) continue;

        // Recurse into ANY nested plain object (not only hardcoded wrapper names) to find real sections/collections
        if (v && typeof v === 'object' && !Array.isArray(v) && !SKIP_SUBTREE_KEYS.has(low)) {
          inspectObject(v, depth + 1);
        }
      }
    };

    inspectObject(parsed, 0);

    // Run deep heuristic discovery whenever NO sections were found yet (even if exts/items/news were already matched!)
    if (out.sections.length === 0) {
      const seenHeuristic = new WeakSet();
      const discoverDeep = (node, depth = 0, parentKeyName = '') => {
        if (!node || typeof node !== 'object' || depth > 6) return;
        if (seenHeuristic.has(node) || consumedContainers.has(node)) return;
        seenHeuristic.add(node);

        if (Array.isArray(node)) {
          for (const elem of node) {
            if (!elem || typeof elem !== 'object' || Array.isArray(elem)) continue;
            const kind = classifyHeuristicRecord(elem, imageHintSets);
            if (kind === 'section') out.sections.push(elem);
            else if (kind === 'ext') out.extensions.push(elem);
            else if (kind === 'live') out.liveChannels.push(elem);
            else if (kind === 'item') out.items.push(elem);
            else discoverDeep(elem, depth + 1, parentKeyName);
          }
          return;
        }

        // Check if this object itself is a map of section/item records (e.g. { "1": { name: ... }, "2": { name: ... } })
        const vals = Object.entries(node);
        const objEntries = vals.filter(([k, v]) => !SKIP_SUBTREE_KEYS.has(k.toLowerCase()) && v && typeof v === 'object' && !Array.isArray(v) && !consumedContainers.has(v));
        if (objEntries.length > 0) {
          let classifiedInMap = 0;
          for (const [idKey, val] of objEntries) {
            const kind = classifyHeuristicRecord(val, imageHintSets);
            if (!kind) continue;
            classifiedInMap++;
            const withId = pickFirstValue(val, ['id', '_id', 'secId', 'sec_id']) !== undefined ? val : { id: idKey, ...val };
            if (kind === 'section') out.sections.push(withId);
            else if (kind === 'ext') out.extensions.push(withId);
            else if (kind === 'live') out.liveChannels.push(withId);
            else if (kind === 'item') out.items.push(withId);
          }
          if (classifiedInMap > 0) return;
        }

        for (const [k, v] of vals) {
          if (SKIP_SUBTREE_KEYS.has(k.toLowerCase())) continue;
          if (v && typeof v === 'object') {
            discoverDeep(v, depth + 1, k);
          }
        }
      };

      discoverDeep(parsed, 0, '');
    }
  }

  // Anti-misclassification guard: if 0 sections were found but items exist with folder/section shapes (and no valid section_id), promote them to real sections instead of dumping into "محتوى مستعاد"!
  if (out.sections.length === 0 && out.items.length > 0) {
    const promoted = [];
    const remainingItems = [];
    for (const item of out.items) {
      const hasSectionRef = pickFirstValue(item, ['section_id', 'sectionId', 'sec_id', 'secId', 'folder_id', 'folderId', 'category_id', 'categoryId']) !== undefined;
      const diskPath = pickFirstString(item, ['full_path', 'fullPath', 'filePath', 'file_path', 'diskPath', 'disk_path', 'path', 'folder', 'dir'], '');
      const isMediaFile = Boolean(diskPath && MEDIA_OR_DOC_FILE_EXT_RE.test(diskPath));
      const posterRaw = pickFirstString(item, ['poster_path', 'posterPath', 'poster', 'image', 'img', 'secImage', 'secImg', 'cover'], '');
      const hasSecImg = matchesImageHint(posterRaw, imageHintSets.secsImages, imageHintSets.secsStems);
      if (!hasSectionRef && !isMediaFile && (hasSecImg || isLikelyDirectoryPath(diskPath) || classifyHeuristicRecord(item, imageHintSets) === 'section')) {
        promoted.push(item);
      } else {
        remainingItems.push(item);
      }
    }
    if (promoted.length > 0) {
      out.sections.push(...promoted);
      out.items = remainingItems;
    }
  }

  // Flatten nested subSections / subFolders / children & nested section items (case-insensitive)
  const flatSections = [];
  const visitSection = (sec, inheritedParentKey = null) => {
    if (!sec || typeof sec !== 'object') return;
    const rawId = pickFirstValue(sec, ['id', '_id', 'secId', 'sec_id', 'subSecId', 'sub_sec_id', 'subId', 'sub_id', 'folderId', 'folder_id', 'catId', 'cat_id', 'key', 'uid']);
    const secKey = rawId !== undefined ? String(rawId) : `auto_sec_${flatSections.length + 1}`;
    const clone = { ...sec, __secKey: secKey };
    const existingParent = pickFirstValue(clone, [
      '__parentKey', 'parent_id', 'parentId', 'parent', 'parentSec', 'parent_sec',
      'parentSecId', 'parent_sec_id', 'parentFolder', 'parentFolderId', 'parent_folder_id',
      'mainSec', 'main_sec', 'mainId', 'main_id', 'mainSectionId', 'main_section_id',
      'subOf', 'sub_of', 'rootId', 'root_id', 'belongTo', 'belongsTo', 'parentName', 'parent_name'
    ]);
    if (inheritedParentKey && existingParent === undefined) {
      clone.__parentKey = inheritedParentKey;
    }
    flatSections.push(clone);

    const nestedItemsRaw = pickFirstValue(sec, ['items', 'contents', 'movies', 'videos', 'files', 'links', 'episodes', 'media']);
    const nestedItems = Array.isArray(nestedItemsRaw) ? nestedItemsRaw : [];
    for (const item of nestedItems) {
      if (item && typeof item === 'object') {
        out.items.push({ ...item, __sectionKey: secKey });
      }
    }

    const nestedExtsRaw = pickFirstValue(sec, ['exts', 'extensions', 'extras']);
    const nestedExts = Array.isArray(nestedExtsRaw) ? nestedExtsRaw : [];
    for (const ext of nestedExts) {
      if (ext && typeof ext === 'object') {
        out.extensions.push({ ...ext, __sectionKey: secKey });
      }
    }

    const nestedSubsRaw = pickFirstValue(sec, [
      'subSections', 'subsections', 'sub_sections', 'subSecs', 'sub_secs',
      'subFolders', 'subfolders', 'sub_folders', 'folders',
      'children', 'childs', 'child', 'subs', 'sub', 'subCategories', 'subMenu', 'submenu', 'branches', 'nodes'
    ]);
    const nestedSubs = extractCollectionEntries(nestedSubsRaw);
    for (const sub of nestedSubs) {
      visitSection({ ...sub, __isSubSectionHint: true }, secKey);
    }
  };

  for (const sec of out.sections) {
    visitSection(sec, null);
  }
  out.sections = flatSections;

  return out;
}

function importEstra7ahJsonIntoDb(db, normalized, imageMapsInput) {
  const imageMaps = imageMapsInput instanceof Map
    ? { posters: imageMapsInput, announcements: new Map(), banners: new Map() }
    : {
        posters: imageMapsInput?.posters instanceof Map ? imageMapsInput.posters : new Map(),
        announcements: imageMapsInput?.announcements instanceof Map ? imageMapsInput.announcements : new Map(),
        banners: imageMapsInput?.banners instanceof Map ? imageMapsInput.banners : new Map()
      };
  const copiedImageMap = imageMaps.posters;

  const stats = {
    sectionsImported: 0,
    subSectionsImported: 0,
    itemsImported: 0,
    extensionsImported: 0,
    orphanItemsCount: 0,
    orphanSectionCreated: false,
    liveChannelsImported: 0,
    newsItemsImported: 0,
    popupAnnouncementsImported: 0,
    promoBannersImported: 0,
    notificationsImported: 0,
    settingsUpdated: 0
  };

  const hasContentData =
    normalized.sections.length > 0 ||
    normalized.items.length > 0 ||
    normalized.extensions.length > 0;

  const hasNotificationData =
    normalized.popupAnnouncements.length > 0 ||
    normalized.promoBanners.length > 0 ||
    normalized.notifications.length > 0 ||
    Boolean(normalized.hasPopupAnnouncements) ||
    Boolean(normalized.hasPromoBanners) ||
    Boolean(normalized.hasNotifications);

  const hasAnyImportableData =
    hasContentData ||
    normalized.liveChannels.length > 0 ||
    normalized.newsItems.length > 0 ||
    hasNotificationData;

  if (!hasAnyImportableData) {
    const keysHint = normalized.detectedTopKeys && normalized.detectedTopKeys.length > 0
      ? ` (المفاتيح المكتشفة: ${normalized.detectedTopKeys.join(', ')})`
      : '';
    throw new Error(`لم يتم العثور على أي أقسام أو عناصر صالحة للاستيراد داخل db/estra7ah.json${keysHint}.`);
  }

  const runImport = db.transaction(() => {
    // 1. Update non-sensitive settings without wiping admin accounts or sessions
    const upsertSetting = db.prepare(`
      INSERT INTO app_settings (key, value, updated_at)
      VALUES (?, ?, datetime('now'))
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')
    `);
    for (const [k, v] of Object.entries(normalized.settings || {})) {
      const key = String(k || '').trim();
      if (!SAFE_SETTINGS_ALLOWLIST.has(key)) continue;
      if (v === undefined || v === null) continue;
      let safeVal = String(v);
      if (key === 'app_promo_url') {
        safeVal = sanitizeRestoredLink(safeVal, { allowExternal: true });
      } else if (key === 'active_theme_id') {
        const cleanThemeId = safeVal.trim();
        safeVal = /^(default|[a-z0-9][a-z0-9_-]{1,60})$/.test(cleanThemeId) ? cleanThemeId : 'default';
        stats.restoredActiveThemeId = safeVal;
      }
      upsertSetting.run(key, safeVal);
      stats.settingsUpdated++;
    }

    // 2. Replace content tables cleanly
    const sectionIdMap = new Map();
    const itemIdMap = new Map();
    const sectionScanPathIndex = [];
    const pendingParentLinks = [];

    if (hasContentData) {
      db.prepare('UPDATE library_items SET parent_item_id = NULL').run();
      db.prepare('DELETE FROM library_items').run();
      db.prepare('DELETE FROM library_paths').run();
      db.prepare('UPDATE sections SET parent_id = NULL').run();
      db.prepare('DELETE FROM sections').run();

      const insertSection = db.prepare(`
        INSERT INTO sections (
          parent_id, name, subtitle, section_type, poster_path, gradient, icon,
          scan_paths_json, auto_scan_enabled, content_mode, view_speed_kbps, download_speed_kbps,
          allow_downloads, is_hidden, sort_order, views
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      normalized.sections.forEach((sec, idx) => {
        const name = pickFirstString(sec, [
          'name', 'title', 'secName', 'sec_name', 'secTitle', 'sec_title',
          'subSecName', 'sub_sec_name', 'subName', 'sub_name', 'subTitle', 'sub_title',
          'catName', 'cat_name', 'folderName', 'folder_name',
          'arabicName', 'arName', 'displayName', 'label', 'text', 'caption', 'الاسم', 'اسم_القسم', 'العنوان'
        ], `قسم ${idx + 1}`);
        const subtitle = pickFirstString(sec, ['subtitle', 'desc', 'description', 'note', 'summary'], '');
        const secTypeRaw = pickFirstString(sec, ['section_type', 'sectionType', 'secType', 'sec_type', 'subSecType', 'type'], sec.__isSubSectionHint ? 'sub' : 'main').toLowerCase();
        const sectionType = ['main', 'sub', 'movies', 'series', 'apps', 'audio', 'articles', 'video', 'gallery', 'links', 'files', 'mixed'].includes(secTypeRaw)
          ? secTypeRaw
          : (sec.__isSubSectionHint ? 'sub' : 'main');
        const posterRaw = pickFirstString(sec, [
          'poster_path', 'posterPath', 'poster', 'image', 'img',
          'secImage', 'sec_image', 'secImg', 'sec_img',
          'subSecImage', 'sub_sec_image', 'subSecImg', 'sub_sec_img', 'subImage', 'sub_image', 'subImg', 'sub_img',
          'imageName', 'imgName', 'imagePath', 'imgPath',
          'photo', 'pic', 'picture', 'cover', 'thumb', 'thumbnail', 'iconPath', 'logo', 'bg'
        ], '');
        const rawSecId = pickFirstValue(sec, ['id', '_id', 'secId', 'sec_id', 'subSecId', 'sub_sec_id', 'subId', 'sub_id', 'folderId', 'folder_id', 'catId', 'cat_id']);
        const posterPath = resolveMatchedPosterFileName(posterRaw, copiedImageMap, [
          rawSecId !== undefined ? String(rawSecId) : '',
          name
        ]);
        const gradient = pickFirstString(sec, ['gradient'], 'from-sky-700 via-slate-900 to-slate-950');
        const icon = pickFirstString(sec, ['icon', 'emoji'], 'folder');
        const scanPathsJson = normalizeScanPathsJson(sec);
        const autoScan = pickFirstBool(sec, ['auto_scan_enabled', 'autoScanEnabled', 'autoScan', 'auto_scan'], scanPathsJson !== '[]') ? 1 : 0;
        const contentModeRaw = pickFirstString(sec, ['content_mode', 'contentMode'], '').toLowerCase();
        const contentMode = ['auto', 'manual', 'both'].includes(contentModeRaw)
          ? contentModeRaw
          : (scanPathsJson !== '[]' ? 'both' : 'both');
        const viewSpeed = Math.max(0, pickFirstNumber(sec, ['view_speed_kbps', 'viewSpeedKbps', 'streamSpeedKbps', 'stream_speed_kbps'], 0));
        const dlSpeed = Math.max(0, pickFirstNumber(sec, ['download_speed_kbps', 'downloadSpeedKbps'], 0));
        const allowDownloads = pickFirstBool(sec, ['allow_downloads', 'allowDownloads'], true) ? 1 : 0;

        let isHidden = pickFirstBool(sec, ['is_hidden', 'isHidden', 'hidden', 'hide'], false) ? 1 : 0;
        const activeVal = pickFirstValue(sec, ['active', 'enabled', 'visible', 'show']);
        if (activeVal === false || activeVal === 0 || activeVal === '0' || activeVal === 'false') {
          isHidden = 1;
        }
        const sortOrder = pickFirstNumber(sec, ['sort_order', 'sortOrder', 'order', 'sort', 'position', 'index', 'rank'], idx + 1);
        const views = Math.max(0, pickFirstNumber(sec, ['views', 'visits', 'clicks', 'hits', 'count'], 0));

        const info = insertSection.run(
          null,
          name,
          subtitle,
          sectionType,
          posterPath,
          gradient,
          icon,
          scanPathsJson,
          autoScan,
          contentMode,
          viewSpeed,
          dlSpeed,
          allowDownloads,
          isHidden,
          sortOrder,
          views
        );
        const newId = Number(info.lastInsertRowid);
        stats.sectionsImported++;

        const keysToMap = [
          sec.__secKey,
          getPropCI(sec, 'id'),
          getPropCI(sec, '_id'),
          getPropCI(sec, 'secId'),
          getPropCI(sec, 'sec_id'),
          getPropCI(sec, 'subSecId'),
          getPropCI(sec, 'sub_sec_id'),
          getPropCI(sec, 'folderId'),
          getPropCI(sec, 'folder_id'),
          getPropCI(sec, 'catId'),
          getPropCI(sec, 'cat_id'),
          getPropCI(sec, 'key'),
          getPropCI(sec, 'uid')
        ]
          .filter((v) => v !== undefined && v !== null && String(v).trim() !== '')
          .map((v) => String(v).trim());
        for (const key of keysToMap) {
          sectionIdMap.set(key, newId);
        }
        sectionIdMap.set(`name:${name.toLowerCase()}`, newId);
        const normName = normalizeTextNorm(name);
        if (normName) sectionIdMap.set(`norm:${normName}`, newId);

        const parentRaw = pickFirstValue(sec, [
          '__parentKey', 'parent_id', 'parentId', 'parent', 'parentSec', 'parent_sec',
          'parentSecId', 'parent_sec_id', 'parentFolder', 'parentFolderId', 'parent_folder_id',
          'mainSec', 'main_sec', 'mainId', 'main_id', 'mainSectionId', 'main_section_id',
          'subOf', 'sub_of', 'rootId', 'root_id', 'belongTo', 'belongsTo', 'parentName', 'parent_name'
        ]);
        if (parentRaw !== undefined && parentRaw !== null && String(parentRaw).trim() !== '' && String(parentRaw) !== '0') {
          pendingParentLinks.push({ childId: newId, parentKey: String(parentRaw).trim() });
        }

        // Register section scan paths in library_paths AND index them for item-path matching
        if (scanPathsJson !== '[]') {
          try {
            const parsedPaths = JSON.parse(scanPathsJson);
            if (Array.isArray(parsedPaths)) {
              for (const dp of parsedPaths) {
                if (typeof dp === 'string' && dp.trim()) {
                  const cleanPath = dp.trim();
                  sectionScanPathIndex.push({
                    sectionId: newId,
                    normPath: cleanPath.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
                  });
                  normalized.libraryPaths.push({
                    label: name,
                    disk_path: cleanPath,
                    section_id: String(sec.__secKey || newId),
                    __resolvedSectionId: newId
                  });
                }
              }
            }
          } catch (_e) { /* ignore */ }
        }

        // If a legacy section directly carries a URL/link, also add it as an accessible link item inside this real section
        const directUrl = pickFirstString(sec, ['url', 'link', 'href', 'external_url', 'externalUrl', 'secUrl', 'sec_url'], '');
        if (/^https?:\/\//i.test(directUrl)) {
          normalized.items.push({
            __sectionKey: String(sec.__secKey || newId),
            __resolvedSectionId: newId,
            title: name,
            subtitle,
            external_url: directUrl,
            item_type: 'link',
            source_type: 'manual',
            custom_poster_path: posterPath,
            views
          });
        }
      });

      // Prefer longest path prefix match first
      sectionScanPathIndex.sort((a, b) => b.normPath.length - a.normPath.length);

      // Second pass: resolve parent_id hierarchy safely (preventing self-loops)
      const updateParent = db.prepare('UPDATE sections SET parent_id = ? WHERE id = ?');
      for (const link of pendingParentLinks) {
        const mappedParent =
          sectionIdMap.get(link.parentKey) ||
          sectionIdMap.get(`name:${link.parentKey.toLowerCase()}`) ||
          sectionIdMap.get(`norm:${normalizeTextNorm(link.parentKey)}`);
        if (mappedParent && mappedParent !== link.childId) {
          updateParent.run(mappedParent, link.childId);
          stats.subSectionsImported++;
        }
      }

      // Restore library_paths if provided (deduplicated by disk_path)
      if (normalized.libraryPaths.length > 0) {
        const insertLibPath = db.prepare(`
          INSERT OR IGNORE INTO library_paths (label, disk_path, section_id, media_type, is_enabled, auto_scan)
          VALUES (?, ?, ?, ?, ?, ?)
        `);
        const seenPaths = new Set();
        for (const lp of normalized.libraryPaths) {
          const diskPath = pickFirstString(lp, ['disk_path', 'diskPath', 'path', 'folder', 'dir'], '');
          if (!diskPath || seenPaths.has(diskPath.toLowerCase())) continue;
          seenPaths.add(diskPath.toLowerCase());
          const label = pickFirstString(lp, ['label', 'name'], path.basename(diskPath) || diskPath);
          const secRef = lp.__resolvedSectionId || pickFirstValue(lp, ['section_id', 'sectionId', 'secId', 'sec_id', 'folderId', 'folder_id']);
          const mappedSec = typeof secRef === 'number'
            ? secRef
            : (secRef != null ? (sectionIdMap.get(String(secRef).trim()) || null) : null);
          const mediaType = pickFirstString(lp, ['media_type', 'mediaType'], 'mixed');
          const isEnabled = pickFirstBool(lp, ['is_enabled', 'isEnabled'], true) ? 1 : 0;
          const autoScan = pickFirstBool(lp, ['auto_scan', 'autoScan'], true) ? 1 : 0;
          insertLibPath.run(label, diskPath, mappedSec, mediaType, isEnabled, autoScan);
        }
      }

      // Lazy fallback ONLY for genuinely orphaned items that failed every matching strategy
      let orphanSectionId = null;
      const ensureOrphanFallbackSection = () => {
        if (orphanSectionId) return orphanSectionId;
        const info = insertSection.run(
          null, 'محتوى مستعاد', 'عناصر يتيمة لم ترتبط بقسم أصلي في النسخة الاحتياطية', 'mixed', '',
          'from-slate-700 via-slate-900 to-slate-950', 'folder', '[]', 0, 'manual', 0, 0, 1, 0, stats.sectionsImported + 99, 0
        );
        orphanSectionId = Number(info.lastInsertRowid);
        stats.orphanSectionCreated = true;
        return orphanSectionId;
      };

      let extsSectionId = null;
      const ensureExtsSection = () => {
        if (extsSectionId) return extsSectionId;
        const existing = sectionIdMap.get('name:الإضافات والروابط') || sectionIdMap.get('name:إضافات') || sectionIdMap.get('norm:اضافات');
        if (existing) {
          extsSectionId = existing;
          return extsSectionId;
        }
        const info = insertSection.run(
          null, 'الإضافات والروابط', 'روابط وملحقات مستعادة من النسخة الاحتياطية', 'links', '',
          'from-indigo-700 via-slate-900 to-slate-950', 'link', '[]', 0, 'manual', 0, 0, 1, 0, stats.sectionsImported + 1, 0
        );
        extsSectionId = Number(info.lastInsertRowid);
        stats.sectionsImported++;
        return extsSectionId;
      };

      const resolveItemSectionId = (item, fullPath, isExt) => {
        if (item.__resolvedSectionId) return { sectionId: item.__resolvedSectionId, isOrphan: false };

        const refCandidates = [
          pickFirstValue(item, ['__sectionKey', 'section_id', 'sectionId', 'sec_id', 'secId', 'folder_id', 'folderId', 'category_id', 'categoryId', 'cat_id', 'catId', 'parentSec', 'parent_sec', 'parent_id', 'parentId']),
          pickFirstString(item, ['sectionName', 'section_name', 'secName', 'sec_name', 'folderName', 'folder_name', 'category', 'section', 'folder'], '')
        ];

        for (const ref of refCandidates) {
          if (ref === undefined || ref === null) continue;
          const str = String(ref).trim();
          if (!str || str === '0') continue;
          const matched =
            sectionIdMap.get(str) ||
            sectionIdMap.get(`name:${str.toLowerCase()}`) ||
            sectionIdMap.get(`norm:${normalizeTextNorm(str)}`);
          if (matched) return { sectionId: matched, isOrphan: false };
        }

        // Fallback: match by disk path prefix against imported section scan paths
        if (fullPath && sectionScanPathIndex.length > 0) {
          const normFile = String(fullPath).replace(/\\/g, '/').toLowerCase();
          for (const entry of sectionScanPathIndex) {
            if (normFile === entry.normPath || normFile.startsWith(entry.normPath + '/')) {
              return { sectionId: entry.sectionId, isOrphan: false };
            }
          }
        }

        if (isExt) {
          return { sectionId: ensureExtsSection(), isOrphan: false };
        }

        // Last resort ONLY: orphan item with no valid matching section
        return { sectionId: ensureOrphanFallbackSection(), isOrphan: true };
      };

      const insertItem = db.prepare(`
        INSERT INTO library_items (
          section_id, parent_item_id, source_type, item_type, title, custom_title, subtitle,
          description, article_body, full_path, path_norm, external_url, relative_path, raw_name,
          custom_poster_path, gradient, icon, file_size, mime_type, extension,
          views, category, release_year, title_norm, search_text_norm,
          is_featured, featured_order, is_exclusive, is_hidden,
          stream_speed_kbps, download_speed_kbps
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      const pendingItemParents = [];

      const insertNormalizedItem = (item, idx, isExt = false) => {
        const title = pickFirstString(item, [
          'title', 'name', 'extName', 'ext_name', 'extTitle', 'ext_title',
          'itemName', 'item_name', 'fileName', 'label', 'caption', 'raw_name', 'العنوان', 'الاسم'
        ], `عنصر ${idx + 1}`);
        const customTitle = pickFirstString(item, ['custom_title', 'customTitle'], '');
        const subtitle = pickFirstString(item, ['subtitle', 'shortDesc'], '');
        const description = pickFirstString(item, ['description', 'desc', 'summary', 'note'], '');
        const articleBody = pickFirstString(item, ['article_body', 'articleBody', 'body', 'content'], '');
        const fullPath = pickFirstString(item, ['full_path', 'fullPath', 'filePath', 'file_path', 'diskPath', 'disk_path', 'localPath', 'path', 'file'], '');
        const externalUrl = pickFirstString(item, ['external_url', 'externalUrl', 'extUrl', 'ext_url', 'url', 'link', 'href', 'target', 'siteUrl', 'webUrl'], '');
        const relativePath = pickFirstString(item, ['relative_path', 'relativePath'], '');
        const rawName = pickFirstString(item, ['raw_name', 'rawName'], title);

        const resolved = resolveItemSectionId(item, fullPath, isExt);
        const secId = resolved.sectionId;
        if (resolved.isOrphan) stats.orphanItemsCount++;

        const posterRaw = pickFirstString(item, [
          'custom_poster_path', 'customPosterPath', 'poster_path', 'posterPath', 'poster',
          'image', 'img', 'extImage', 'ext_image', 'extImg', 'ext_img',
          'imageName', 'imgName', 'photo', 'pic', 'cover', 'thumb', 'thumbnail', 'iconPath', 'logo'
        ], '');
        const rawItemId = pickFirstValue(item, ['id', '_id', 'extId', 'ext_id']);
        const customPosterPath = resolveMatchedPosterFileName(posterRaw, copiedImageMap, [
          rawItemId !== undefined ? String(rawItemId) : '',
          title
        ]);

        let itemType = pickFirstString(item, ['item_type', 'itemType', 'type'], '').toLowerCase();
        if (!['folder', 'movie', 'video', 'article', 'audio', 'download', 'image', 'link'].includes(itemType)) {
          if (externalUrl) itemType = 'link';
          else if (articleBody) itemType = 'article';
          else if (/\.(mp4|mkv|webm|avi|mov|m4v|ogv|ts|m2ts|flv|wmv|mpg|mpeg|3gp|rm|rmvb)$/i.test(fullPath)) itemType = 'video';
          else if (/\.(mp3|wav|ogg|m4a|flac)$/i.test(fullPath)) itemType = 'audio';
          else if (/\.(jpg|jpeg|png|webp|gif)$/i.test(fullPath)) itemType = 'image';
          else itemType = isExt ? 'link' : 'movie';
        }

        const sourceTypeRaw = pickFirstString(item, ['source_type', 'sourceType'], '').toLowerCase();
        const sourceType = ['auto', 'manual'].includes(sourceTypeRaw) ? sourceTypeRaw : (fullPath ? 'auto' : 'manual');
        const gradient = pickFirstString(item, ['gradient'], '');
        const icon = pickFirstString(item, ['icon'], '');
        const fileSize = Math.max(0, pickFirstNumber(item, ['file_size', 'fileSize', 'size'], 0));
        const mimeType = pickFirstString(item, ['mime_type', 'mimeType'], '');
        const extension = pickFirstString(item, ['extension', 'ext'], '');
        const views = Math.max(0, pickFirstNumber(item, ['views', 'visits', 'clicks', 'hits', 'count'], 0));
        const category = pickFirstString(item, ['category', 'genre'], '');
        const releaseYearRaw = pickFirstNumber(item, ['release_year', 'releaseYear', 'year'], 0);
        const releaseYear = releaseYearRaw >= 1900 && releaseYearRaw <= 2100 ? releaseYearRaw : null;
        const isFeatured = pickFirstBool(item, ['is_featured', 'isFeatured', 'featured'], false) ? 1 : 0;
        const featuredOrder = pickFirstNumber(item, ['featured_order', 'featuredOrder'], 0);
        const isExclusive = pickFirstBool(item, ['is_exclusive', 'isExclusive', 'exclusive'], false) ? 1 : 0;
        const isHidden = pickFirstBool(item, ['is_hidden', 'isHidden', 'hidden'], false) ? 1 : 0;
        const streamSpeed = Math.max(0, pickFirstNumber(item, ['stream_speed_kbps', 'streamSpeedKbps'], 0));
        const downloadSpeed = Math.max(0, pickFirstNumber(item, ['download_speed_kbps', 'downloadSpeedKbps'], 0));

        const titleNorm = normalizeTextNorm(customTitle || title);
        const searchNorm = normalizeTextNorm([title, customTitle, subtitle, description, category, releaseYear || ''].join(' '));
        const pathNorm = fullPath ? normalizePathNorm(fullPath) : '';

        const info = insertItem.run(
          secId,
          null,
          sourceType,
          itemType,
          title,
          customTitle,
          subtitle,
          description,
          articleBody,
          fullPath,
          pathNorm,
          externalUrl,
          relativePath,
          rawName,
          customPosterPath,
          gradient,
          icon,
          fileSize,
          mimeType,
          extension,
          views,
          category,
          releaseYear,
          titleNorm,
          searchNorm,
          isFeatured,
          featuredOrder,
          isExclusive,
          isHidden,
          streamSpeed,
          downloadSpeed
        );

        const newItemId = Number(info.lastInsertRowid);
        const mappedKey = getPropCI(item, 'id') ?? getPropCI(item, '_id');
        if (mappedKey != null) itemIdMap.set(String(mappedKey), newItemId);
        const pItem = pickFirstValue(item, ['parent_item_id', 'parentItemId']);
        if (pItem != null && String(pItem).trim() !== '' && String(pItem) !== '0') {
          pendingItemParents.push({ childId: newItemId, parentKey: String(pItem) });
        }

        if (isExt) stats.extensionsImported++;
        else stats.itemsImported++;
      };

      normalized.items.forEach((item, idx) => {
        insertNormalizedItem(item, idx, false);
      });

      normalized.extensions.forEach((ext, idx) => {
        insertNormalizedItem(ext, idx, true);
      });

      const updateItemParent = db.prepare('UPDATE library_items SET parent_item_id = ? WHERE id = ?');
      for (const link of pendingItemParents) {
        const mapped = itemIdMap.get(link.parentKey);
        if (mapped && mapped !== link.childId) {
          updateItemParent.run(mapped, link.childId);
        }
      }
    }

    // 3. Import live channels if present
    if (normalized.liveChannels.length > 0) {
      db.prepare('DELETE FROM live_channels').run();
      const insertLive = db.prepare(`
        INSERT INTO live_channels (name, category, stream_url, poster_path, description, is_active, views)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `);
      normalized.liveChannels.forEach((ch, idx) => {
        const url = pickFirstString(ch, ['stream_url', 'streamUrl', 'url', 'link', 'src'], '');
        if (!url) return;
        const name = pickFirstString(ch, ['name', 'title'], `قناة ${idx + 1}`);
        const category = pickFirstString(ch, ['category', 'group'], 'بث مباشر');
        const posterRaw = pickFirstString(ch, ['poster_path', 'posterPath', 'poster', 'image', 'img', 'logo'], '');
        const poster = resolveMatchedPosterFileName(posterRaw, copiedImageMap);
        const desc = pickFirstString(ch, ['description', 'desc'], '');
        const isActive = pickFirstBool(ch, ['is_active', 'isActive', 'active'], true) ? 1 : 0;
        const views = Math.max(0, pickFirstNumber(ch, ['views', 'visits'], 0));
        insertLive.run(name, category, url, poster, desc, isActive, views);
        stats.liveChannelsImported++;
      });
    }

    // 4. Import news items if present
    if (normalized.newsItems.length > 0) {
      db.prepare('DELETE FROM news_items').run();
      const insertNews = db.prepare(`
        INSERT INTO news_items (title, body, level, is_active)
        VALUES (?, ?, ?, ?)
      `);
      normalized.newsItems.forEach((n) => {
        const title = pickFirstString(n, ['title', 'text', 'message', 'headline', 'name'], '');
        if (!title) return;
        const body = pickFirstString(n, ['body', 'details', 'desc', 'description'], '');
        const levelRaw = pickFirstString(n, ['level', 'type'], 'info').toLowerCase();
        const level = ['info', 'warn', 'success', 'danger'].includes(levelRaw) ? levelRaw : 'info';
        const isActive = pickFirstBool(n, ['is_active', 'isActive', 'active'], true) ? 1 : 0;
        insertNews.run(title, body, level, isActive);
        stats.newsItemsImported++;
      });
    }
    // 5. Import popup announcements (active, scheduled, stopped, expired) if present in backup
    if (normalized.hasPopupAnnouncements || normalized.popupAnnouncements.length > 0) {
      db.prepare('DELETE FROM announcement_impressions').run();
      db.prepare('DELETE FROM popup_announcements').run();
      const insertAnnouncement = db.prepare(`
        INSERT INTO popup_announcements (
          title, body, image_path, internal_link, cta_label, priority, status,
          starts_at_ms, ends_at_ms, duration_minutes, display_seconds,
          max_shows_per_user, cooldown_minutes, views_count, clicks_count, dismissals_count,
          created_by, stopped_by, stopped_at_ms, created_at_ms, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const ann of normalized.popupAnnouncements) {
        const title = pickFirstString(ann, ['title', 'name'], '');
        if (!title) continue;
        const body = pickFirstString(ann, ['body', 'message', 'text', 'description'], '');
        const imgRaw = pickFirstString(ann, ['image_path', 'imagePath', 'image', 'imageUrl', 'image_url'], '');
        const resolvedAnnImg =
          resolveMatchedPosterFileName(imgRaw, imageMaps.announcements) ||
          resolveMatchedPosterFileName(imgRaw, imageMaps.posters);
        const internalLink = sanitizeRestoredLink(
          pickFirstString(ann, ['internal_link', 'internalLink', 'link'], ''),
          { allowExternal: false }
        );
        const ctaLabel = pickFirstString(ann, ['cta_label', 'ctaLabel'], 'عرض التفاصيل').slice(0, 60);
        const priorityRaw = pickFirstString(ann, ['priority'], 'normal').toLowerCase();
        const priority = priorityRaw === 'important' ? 'important' : 'normal';
        const statusRaw = pickFirstString(ann, ['status'], 'active').toLowerCase();
        const status = statusRaw === 'stopped' ? 'stopped' : 'active';
        const startsAtMs = Math.max(0, pickFirstNumber(ann, ['starts_at_ms', 'startsAtMs'], 0));
        const endsAtMs = Math.max(0, pickFirstNumber(ann, ['ends_at_ms', 'endsAtMs'], 0));
        const durationMinutes = Math.max(0, pickFirstNumber(ann, ['duration_minutes', 'durationMinutes'], 0));
        const displaySeconds = Math.max(0, Math.min(300, pickFirstNumber(ann, ['display_seconds', 'displaySeconds'], 0)));
        const maxShowsPerUser = Math.max(1, Math.min(20, pickFirstNumber(ann, ['max_shows_per_user', 'maxShowsPerUser'], 1)));
        const cooldownMinutes = Math.max(0, Math.min(43200, pickFirstNumber(ann, ['cooldown_minutes', 'cooldownMinutes'], 1440)));
        const viewsCount = Math.max(0, pickFirstNumber(ann, ['views_count', 'viewsCount'], 0));
        const clicksCount = Math.max(0, pickFirstNumber(ann, ['clicks_count', 'clicksCount'], 0));
        const dismissalsCount = Math.max(0, pickFirstNumber(ann, ['dismissals_count', 'dismissalsCount'], 0));
        const createdBy = pickFirstString(ann, ['created_by', 'createdBy'], 'الإدارة').slice(0, 80);
        const stoppedBy = pickFirstString(ann, ['stopped_by', 'stoppedBy'], '').slice(0, 80);
        const stoppedAtMs = Math.max(0, pickFirstNumber(ann, ['stopped_at_ms', 'stoppedAtMs'], 0));
        const createdAtMs = Math.max(0, pickFirstNumber(ann, ['created_at_ms', 'createdAtMs'], Date.now()));
        const createdAt = pickFirstString(ann, ['created_at', 'createdAt'], new Date(createdAtMs || Date.now()).toISOString().replace('T', ' ').slice(0, 19));
        insertAnnouncement.run(
          title.slice(0, 200),
          body.slice(0, 2000),
          resolvedAnnImg,
          internalLink,
          ctaLabel,
          priority,
          status,
          startsAtMs,
          endsAtMs,
          durationMinutes,
          displaySeconds,
          maxShowsPerUser,
          cooldownMinutes,
          viewsCount,
          clicksCount,
          dismissalsCount,
          createdBy,
          stoppedBy,
          stoppedAtMs,
          createdAtMs,
          createdAt
        );
        stats.popupAnnouncementsImported++;
      }
    }

    // 6. Import rotating promo banner slider images & metadata if present in backup
    if (normalized.hasPromoBanners || normalized.promoBanners.length > 0) {
      db.prepare('DELETE FROM promo_banner_slides').run();
      const insertBanner = db.prepare(`
        INSERT INTO promo_banner_slides (
          title, subtitle, image_path, target_url, sort_order, is_active, created_by, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);
      normalized.promoBanners.forEach((slide, idx) => {
        const imgRaw = pickFirstString(slide, ['image_path', 'imagePath', 'image', 'imageUrl', 'image_url'], '');
        const resolvedBannerImg =
          resolveMatchedPosterFileName(imgRaw, imageMaps.banners) ||
          resolveMatchedPosterFileName(imgRaw, imageMaps.posters);
        if (!resolvedBannerImg) return;
        const title = pickFirstString(slide, ['title', 'name'], '').slice(0, 160);
        const subtitle = pickFirstString(slide, ['subtitle', 'description'], '').slice(0, 240);
        const targetUrl = sanitizeRestoredLink(
          pickFirstString(slide, ['target_url', 'targetUrl', 'url', 'link'], ''),
          { allowExternal: true }
        );
        const sortOrder = Math.max(0, pickFirstNumber(slide, ['sort_order', 'sortOrder', 'order'], idx + 1));
        const isActive = pickFirstBool(slide, ['is_active', 'isActive', 'active'], true) ? 1 : 0;
        const createdBy = pickFirstString(slide, ['created_by', 'createdBy'], 'الإدارة').slice(0, 80);
        const createdAt = pickFirstString(slide, ['created_at', 'createdAt'], new Date().toISOString().replace('T', ' ').slice(0, 19));
        insertBanner.run(title, subtitle, resolvedBannerImg, targetUrl, sortOrder, isActive, createdBy, createdAt);
        stats.promoBannersImported++;
      });
    }

    // 7. Import admin/system notifications if present in backup
    if (normalized.hasNotifications || normalized.notifications.length > 0) {
      db.prepare('DELETE FROM notification_reads').run();
      db.prepare('DELETE FROM notifications').run();
      const insertNotif = db.prepare(`
        INSERT INTO notifications (
          type, title, body, level, internal_link, image_url,
          section_id, item_id, target_user_id, target_role,
          created_by, is_active, created_at_ms, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const n of normalized.notifications) {
        const title = pickFirstString(n, ['title', 'name'], '');
        if (!title) continue;
        const typeRaw = pickFirstString(n, ['type'], 'admin').toLowerCase();
        const type = ['new_content', 'admin', 'system'].includes(typeRaw) ? typeRaw : 'admin';
        const body = pickFirstString(n, ['body', 'message', 'text'], '');
        const levelRaw = pickFirstString(n, ['level'], 'info').toLowerCase();
        const level = ['info', 'success', 'warning', 'urgent'].includes(levelRaw) ? levelRaw : 'info';
        const internalLink = sanitizeRestoredLink(
          pickFirstString(n, ['internal_link', 'internalLink', 'link'], ''),
          { allowExternal: false }
        );
        const imageUrl = sanitizeRestoredLocalImageUrl(pickFirstString(n, ['image_url', 'imageUrl'], ''));
        const rawSecId = pickFirstValue(n, ['section_id', 'sectionId']);
        const mappedSecId = rawSecId != null && String(rawSecId).trim() !== ''
          ? (sectionIdMap.get(String(rawSecId).trim()) ?? (hasContentData ? null : (Number.parseInt(rawSecId, 10) || null)))
          : null;
        const rawItemId = pickFirstValue(n, ['item_id', 'itemId']);
        const mappedItemId = rawItemId != null && String(rawItemId).trim() !== ''
          ? (itemIdMap.get(String(rawItemId).trim()) ?? (hasContentData ? null : (Number.parseInt(rawItemId, 10) || null)))
          : null;
        const rawTargetUser = pickFirstValue(n, ['target_user_id', 'targetUserId']);
        const targetUserId = rawTargetUser != null && Number.isInteger(Number(rawTargetUser)) && Number(rawTargetUser) > 0
          ? Number(rawTargetUser)
          : null;
        const targetRoleRaw = pickFirstString(n, ['target_role', 'targetRole'], '').toLowerCase();
        const targetRole = ['admin', 'moderator', 'editor', 'viewer', 'user'].includes(targetRoleRaw) ? targetRoleRaw : '';
        const createdBy = pickFirstString(n, ['created_by', 'createdBy'], 'الإدارة').slice(0, 80);
        const isActive = pickFirstBool(n, ['is_active', 'isActive', 'active'], true) ? 1 : 0;
        const createdAtMs = Math.max(0, pickFirstNumber(n, ['created_at_ms', 'createdAtMs'], Date.now()));
        const createdAt = pickFirstString(n, ['created_at', 'createdAt'], new Date(createdAtMs || Date.now()).toISOString().replace('T', ' ').slice(0, 19));
        insertNotif.run(
          type,
          title.slice(0, 200),
          body.slice(0, 2000),
          level,
          internalLink,
          imageUrl,
          mappedSecId,
          mappedItemId,
          targetUserId,
          targetRole,
          createdBy,
          isActive,
          createdAtMs,
          createdAt
        );
        stats.notificationsImported++;
      }
    }
  });

  // Single batched transaction commits & persists magazine.db atomically ONCE (no redundant double-persist or full reloadFromDisk!)
  // Temporarily relax FK checks outside the transaction (SQLite requires PRAGMA foreign_keys outside tx) so nested sections/episodes/watch_history never fail on full replacement
  const prevSuppress = Boolean(db._suppressPersist);
  db._suppressPersist = true;
  try {
    db.exec('PRAGMA foreign_keys = OFF;');
  } finally {
    db._suppressPersist = prevSuppress;
  }
  try {
    runImport();
  } finally {
    const prevSup2 = Boolean(db._suppressPersist);
    db._suppressPersist = true;
    try {
      db.exec('PRAGMA foreign_keys = ON;');
    } finally {
      db._suppressPersist = prevSup2;
    }
  }
  if (db._dirty && typeof db.persist === 'function') {
    db.persist(true);
  }

  // Hard verification directly against live SQLite magazine.db AFTER atomic commit & persist!
  const verifiedSections = safeCount(db, 'sections');
  const verifiedRootSections = Number(db.prepare('SELECT COUNT(*) AS cnt FROM sections WHERE parent_id IS NULL').get()?.cnt || 0);
  const verifiedSubSections = Number(db.prepare('SELECT COUNT(*) AS cnt FROM sections WHERE parent_id IS NOT NULL').get()?.cnt || 0);
  const verifiedItems = safeCount(db, 'library_items');
  const verifiedLive = safeCount(db, 'live_channels');
  const verifiedNews = safeCount(db, 'news_items');
  const notificationStats = computeNotificationStatsFromDb(db);

  if (hasContentData && verifiedSections <= 0) {
    throw new Error('فشل التحقق بعد الاستعادة: عدد الأقسام في قاعدة البيانات لا يزال 0 بعد قراءة db/estra7ah.json.');
  }
  if (
    verifiedSections +
    verifiedItems +
    verifiedLive +
    verifiedNews +
    notificationStats.totalAnnouncements +
    notificationStats.promoBannersCount +
    notificationStats.totalNotifications <= 0 &&
    !hasNotificationData
  ) {
    throw new Error('فشل التحقق بعد الاستعادة: لم يتم إدخال أي أقسام أو عناصر في قاعدة البيانات.');
  }

  return {
    ...stats,
    sectionsCount: verifiedSections,
    rootSectionsCount: verifiedRootSections,
    subSectionsCount: verifiedSubSections,
    itemsCount: verifiedItems,
    liveChannelsCount: verifiedLive,
    newsItemsCount: verifiedNews,
    popupAnnouncementsCount: notificationStats.totalAnnouncements,
    promoBannersCount: notificationStats.promoBannersCount,
    notificationsCount: notificationStats.totalNotifications,
    notificationStats
  };
}

function isUnsafeZipEntryPath(rawPath) {
  const s = String(rawPath || '');
  if (!s || s.includes('\0')) return true;
  if (/^[a-zA-Z]:/.test(s) || s.startsWith('\\\\') || s.startsWith('//')) return true;
  const parts = s.replace(/\\/g, '/').split('/');
  for (const part of parts) {
    if (part === '..') return true;
  }
  return false;
}

function resolveSafeExtractionPath(targetDir, safeFileName) {
  if (!targetDir || !safeFileName) return '';
  const root = path.resolve(targetDir);
  const dest = path.resolve(root, safeFileName);
  const rel = path.relative(root, dest);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    return '';
  }
  return dest;
}

function collectZipMediaEntries(entries) {
  const imageHintSets = {
    secsImages: new Set(),
    secsStems: new Set(),
    extsImages: new Set(),
    extsStems: new Set()
  };
  const posterEntries = [];
  const announcementEntries = [];
  const bannerEntries = [];
  const avatarEntries = [];
  const plannedMaps = {
    posters: new Map(),
    announcements: new Map(),
    banners: new Map(),
    avatars: new Map()
  };
  const seenKeys = new Set();
  let skippedFiles = 0;

  for (const entry of entries) {
    if (entry.isDir) continue;
    if (isUnsafeZipEntryPath(entry.name)) {
      skippedFiles++;
      continue;
    }
    const lowerPath = String(entry.name || '').replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
    const isAnnFolder = /(^|\/)(announcements|uploads\/announcements)\//i.test(lowerPath);
    const isBannerFolder = /(^|\/)(banners|uploads\/banners)\//i.test(lowerPath);
    const isAvatarFolder = /(^|\/)(avatars|uploads\/avatars)\//i.test(lowerPath);
    const isPosterFolder = /(^|\/)(secsimag|extsimage|posters|uploads\/posters)\//i.test(lowerPath);
    if (!isAnnFolder && !isBannerFolder && !isAvatarFolder && !isPosterFolder) continue;

    if (entry.corrupt || !entry.data || entry.data.length === 0) {
      skippedFiles++;
      continue;
    }

    const safeFileName = sanitizeImageBaseName(entry.name);
    if (!safeFileName || !isValidImageBuffer(safeFileName, entry.data)) {
      skippedFiles++;
      continue;
    }

    const lowerFile = safeFileName.toLowerCase();
    const stem = lowerFile.replace(/\.[^.]+$/, '');
    const normStem = normalizeTextNorm(stem);

    if (isAnnFolder) {
      if (seenKeys.has(`announcements:${lowerFile}`)) continue;
      seenKeys.add(`announcements:${lowerFile}`);
      plannedMaps.announcements.set(lowerFile, safeFileName);
      announcementEntries.push({ bucket: 'announcements', safeFileName, data: entry.data });
    } else if (isBannerFolder) {
      if (seenKeys.has(`banners:${lowerFile}`)) continue;
      seenKeys.add(`banners:${lowerFile}`);
      plannedMaps.banners.set(lowerFile, safeFileName);
      bannerEntries.push({ bucket: 'banners', safeFileName, data: entry.data });
    } else if (isAvatarFolder) {
      if (seenKeys.has(`avatars:${lowerFile}`)) continue;
      seenKeys.add(`avatars:${lowerFile}`);
      plannedMaps.avatars.set(lowerFile, safeFileName);
      avatarEntries.push({ bucket: 'avatars', safeFileName, data: entry.data });
    } else {
      if (/(^|\/)secsimag\//i.test(lowerPath)) {
        imageHintSets.secsImages.add(lowerFile);
        if (stem) imageHintSets.secsStems.add(stem);
        if (normStem) imageHintSets.secsStems.add(normStem);
      }
      if (/(^|\/)extsimage\//i.test(lowerPath)) {
        imageHintSets.extsImages.add(lowerFile);
        if (stem) imageHintSets.extsStems.add(stem);
        if (normStem) imageHintSets.extsStems.add(normStem);
      }
      if (seenKeys.has(`posters:${lowerFile}`)) continue;
      seenKeys.add(`posters:${lowerFile}`);
      plannedMaps.posters.set(lowerFile, safeFileName);
      posterEntries.push({ bucket: 'posters', safeFileName, data: entry.data });
    }
  }

  return {
    imageHintSets,
    posterEntries,
    announcementEntries,
    bannerEntries,
    avatarEntries,
    plannedMaps,
    skippedFiles
  };
}

function mergeAuxiliaryNotificationFiles(entries, normalizedJson) {
  let skippedAux = 0;
  if (!normalizedJson) return { skippedAux };

  const mergeSettingsObj = (obj) => {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return;
    for (const [k, v] of Object.entries(obj)) {
      if (!Object.prototype.hasOwnProperty.call(normalizedJson.settings, k) && v !== undefined && v !== null) {
        normalizedJson.settings[k] = v;
      }
    }
  };

  const annEntry = entries.find((e) => !e.isDir && /(^|\/)db\/announcements\.json$/i.test(e.name))
    || entries.find((e) => !e.isDir && /(^|\/)announcements\.json$/i.test(e.name));
  if (annEntry) {
    if (annEntry.corrupt || !annEntry.data || annEntry.data.length === 0) {
      skippedAux++;
    } else {
      try {
        const parsed = JSON.parse(annEntry.data.toString('utf8').replace(/^\uFEFF/, '').trim());
        if (parsed && typeof parsed === 'object') {
          const popupsRaw = pickFirstValue(parsed, ['popupAnnouncements', 'popup_announcements', 'announcements']);
          if (!normalizedJson.hasPopupAnnouncements && popupsRaw !== undefined) {
            normalizedJson.hasPopupAnnouncements = true;
            normalizedJson.popupAnnouncements.push(...extractCollectionEntries(popupsRaw));
          }
          const bannersRaw = pickFirstValue(parsed, ['promoBanners', 'promo_banners', 'promo_banner_slides', 'slides']);
          if (!normalizedJson.hasPromoBanners && bannersRaw !== undefined) {
            normalizedJson.hasPromoBanners = true;
            normalizedJson.promoBanners.push(...extractCollectionEntries(bannersRaw));
          }
          mergeSettingsObj(pickFirstValue(parsed, ['settings', 'promoSettings', 'notificationSettings']));
        }
      } catch (_e) {
        skippedAux++;
      }
    }
  }

  const notifEntry = entries.find((e) => !e.isDir && /(^|\/)db\/notifications\.json$/i.test(e.name))
    || entries.find((e) => !e.isDir && /(^|\/)notifications\.json$/i.test(e.name));
  if (notifEntry) {
    if (notifEntry.corrupt || !notifEntry.data || notifEntry.data.length === 0) {
      skippedAux++;
    } else {
      try {
        const parsed = JSON.parse(notifEntry.data.toString('utf8').replace(/^\uFEFF/, '').trim());
        if (parsed && typeof parsed === 'object') {
          const notifsRaw = Array.isArray(parsed)
            ? parsed
            : pickFirstValue(parsed, ['notifications', 'admin_notifications', 'items']);
          if (!normalizedJson.hasNotifications && notifsRaw !== undefined) {
            normalizedJson.hasNotifications = true;
            normalizedJson.notifications.push(...extractCollectionEntries(notifsRaw));
          }
          mergeSettingsObj(pickFirstValue(parsed, ['settings', 'notificationSettings']));
        }
      } catch (_e) {
        skippedAux++;
      }
    }
  }

  return { skippedAux };
}

function appendFallbackAnnouncementAndBannerCopies(normalizedJson, media) {
  if (!normalizedJson) return;
  const posterByLower = new Map();
  for (const p of media.posterEntries) {
    posterByLower.set(p.safeFileName.toLowerCase(), p);
  }
  for (const ann of normalizedJson.popupAnnouncements || []) {
    const imgRaw = pickFirstString(ann, ['image_path', 'imagePath', 'image', 'imageUrl', 'image_url'], '');
    if (!imgRaw) continue;
    const base = sanitizeImageBaseName(String(imgRaw).split(/[?#]/)[0]);
    if (!base) continue;
    const low = base.toLowerCase();
    if (!media.plannedMaps.announcements.has(low) && posterByLower.has(low)) {
      const src = posterByLower.get(low);
      media.plannedMaps.announcements.set(low, src.safeFileName);
      media.announcementEntries.push({ bucket: 'announcements', safeFileName: src.safeFileName, data: src.data });
    }
  }
  for (const slide of normalizedJson.promoBanners || []) {
    const imgRaw = pickFirstString(slide, ['image_path', 'imagePath', 'image', 'imageUrl', 'image_url'], '');
    if (!imgRaw) continue;
    const base = sanitizeImageBaseName(String(imgRaw).split(/[?#]/)[0]);
    if (!base) continue;
    const low = base.toLowerCase();
    if (!media.plannedMaps.banners.has(low) && posterByLower.has(low)) {
      const src = posterByLower.get(low);
      media.plannedMaps.banners.set(low, src.safeFileName);
      media.bannerEntries.push({ bucket: 'banners', safeFileName: src.safeFileName, data: src.data });
    }
  }
}

function resolveRestoreTargetDirs(options = {}) {
  const postersDir = options.postersDir ? path.resolve(options.postersDir) : '';
  const uploadsDir = options.uploadsDir ? path.resolve(options.uploadsDir) : (postersDir ? path.dirname(postersDir) : '');
  const announcementsDir = options.announcementsDir
    ? path.resolve(options.announcementsDir)
    : (uploadsDir ? path.join(uploadsDir, 'announcements') : '');
  const bannersDir = options.bannersDir
    ? path.resolve(options.bannersDir)
    : (uploadsDir ? path.join(uploadsDir, 'banners') : '');
  const avatarsDir = options.avatarsDir
    ? path.resolve(options.avatarsDir)
    : (uploadsDir ? path.join(uploadsDir, 'avatars') : '');
  return { postersDir, uploadsDir, announcementsDir, bannersDir, avatarsDir };
}

function buildRestoreSummaryMessage({
  verifiedSections,
  verifiedRootSections,
  verifiedSubSections,
  verifiedItems,
  imagesRestored,
  popupAnnouncementsCount,
  promoBannersCount,
  notificationsCount,
  orphanWarning
}) {
  const extras = [];
  if (popupAnnouncementsCount > 0) extras.push(`${popupAnnouncementsCount} إعلان منبثق`);
  if (promoBannersCount > 0) extras.push(`${promoBannersCount} صورة بنر`);
  if (notificationsCount > 0) extras.push(`${notificationsCount} إشعار`);
  const extraPart = extras.length > 0 ? `، ${extras.join('، ')}` : '';
  return `تمت الاستعادة: ${verifiedSections} قسم (${verifiedRootSections} رئيسي، ${verifiedSubSections} فرعي)، ${verifiedItems} عنصر، ${imagesRestored} صورة${extraPart}${orphanWarning ? ` — ${orphanWarning}` : ''}`;
}

function assertZipOnlyBackupInput(rawBuffer, sourceName = '') {
  const buf = Buffer.isBuffer(rawBuffer) ? rawBuffer : Buffer.from(rawBuffer || []);
  const cleanName = String(sourceName || '').trim();
  if (cleanName && DISALLOWED_DB_EXT_RE.test(cleanName)) {
    throw new Error('صيغة .db لم تعد مدعومة — نظام النسخ الاحتياطي والاستعادة يعتمد حزم .zip فقط.');
  }
  if (buf.length >= 16 && buf.subarray(0, 16).equals(SQLITE_HEADER)) {
    throw new Error('صيغة .db لم تعد مدعومة — يرجى استعادة حزمة نسخة احتياطية بصيغة .zip فقط.');
  }
  if (!isZipBuffer(buf)) {
    throw new Error('الملف المرفوع ليس أرشيف ZIP صالحاً — نظام الاستعادة يقبل حزم .zip فقط.');
  }
  return buf;
}

/**
 * Safely validates and restores a ZIP backup archive synchronously:
 * - Hardened against Zip Slip / Path Traversal
 * - Enforces ZIP-only input (rejects raw .db files)
 * - Prefers valid embedded SQLite (db/magazine.db) when present, falling back to db/estra7ah.json
 * - Copies valid images from SecsImag/, ExtsImage/, announcements/, banners/, avatars/
 * - Creates/reuses automatic safety backup pre-restore-*.zip BEFORE mutating DB
 */
function restoreZipBackupBuffer(db, backupsDir, buffer, sourceName = 'upload.zip', options = {}) {
  const buf = assertZipOnlyBackupInput(buffer, sourceName);
  const entries = readZipEntries(buf, { tolerant: true });
  if (entries.length === 0) {
    throw new Error('أرشيف ZIP فارغ ولا يحتوي على بيانات للاستعادة.');
  }

  let jsonEntry = entries.find((e) => !e.isDir && /(^|\/)db\/estra7ah\.json$/i.test(e.name))
    || entries.find((e) => !e.isDir && /(^|\/)estra7ah\.json$/i.test(e.name));

  let sqliteEntry = entries.find((e) =>
    !e.isDir &&
    !e.corrupt &&
    /\.(db|sqlite|sqlite3)$/i.test(e.name) &&
    e.data.length >= 100 &&
    e.data.subarray(0, 16).equals(SQLITE_HEADER)
  ) || null;

  if (sqliteEntry && typeof db.validateBuffer === 'function') {
    try {
      db.validateBuffer(sqliteEntry.data);
    } catch (sqlValErr) {
      if (!jsonEntry) throw sqlValErr;
      sqliteEntry = null;
    }
  }

  if (!jsonEntry && !sqliteEntry) {
    throw new Error('أرشيف ZIP غير صالح: لم يتم العثور على magazine.db أو db/estra7ah.json سليم داخل الأرشيف.');
  }

  const media = collectZipMediaEntries(entries);
  let skippedFiles = media.skippedFiles;

  let normalizedJson = null;
  if (!sqliteEntry && jsonEntry) {
    if (jsonEntry.corrupt || jsonEntry.data.length === 0) {
      throw new Error('ملف db/estra7ah.json داخل الأرشيف تالف أو فارغ.');
    }
    const parsedJson = parseEstra7ahJsonBuffer(jsonEntry.data);
    normalizedJson = normalizeIncomingPayload(parsedJson, media.imageHintSets);
    const { skippedAux } = mergeAuxiliaryNotificationFiles(entries, normalizedJson);
    skippedFiles += skippedAux;
    appendFallbackAnnouncementAndBannerCopies(normalizedJson, media);

    const totalMapped =
      normalizedJson.sections.length +
      normalizedJson.items.length +
      normalizedJson.extensions.length +
      normalizedJson.liveChannels.length +
      normalizedJson.newsItems.length +
      normalizedJson.popupAnnouncements.length +
      normalizedJson.promoBanners.length +
      normalizedJson.notifications.length;

    if (
      totalMapped <= 0 &&
      !normalizedJson.hasPopupAnnouncements &&
      !normalizedJson.hasPromoBanners &&
      !normalizedJson.hasNotifications
    ) {
      const keysHint = normalizedJson.detectedTopKeys.length > 0
        ? ` (المفاتيح المكتشفة في الملف: ${normalizedJson.detectedTopKeys.join(', ')})`
        : '';
      throw new Error(`ملف db/estra7ah.json لا يحتوي على أي أقسام أو عناصر قابلة للاستعادة${keysHint}.`);
    }
  }

  const safetySnapshot = createSafetyPreRestoreSnapshot(db, backupsDir);
  const { postersDir, announcementsDir, bannersDir, avatarsDir } = resolveRestoreTargetDirs(options);

  const copiedMaps = {
    posters: new Map(),
    announcements: new Map(),
    banners: new Map(),
    avatars: new Map()
  };
  let imagesRestored = 0;
  let announcementImagesRestored = 0;
  let bannerImagesRestored = 0;

  const extractBucketSync = (list, targetDir, mapRef, counterType) => {
    if (!targetDir || !list.length) return;
    fs.mkdirSync(targetDir, { recursive: true });
    for (const img of list) {
      const destPath = resolveSafeExtractionPath(targetDir, img.safeFileName);
      if (destPath) {
        try {
          fs.writeFileSync(destPath, img.data);
          mapRef.set(img.safeFileName.toLowerCase(), img.safeFileName);
          imagesRestored++;
          if (counterType === 'announcements') announcementImagesRestored++;
          else if (counterType === 'banners') bannerImagesRestored++;
        } catch (_writeErr) {
          skippedFiles++;
        }
      } else {
        skippedFiles++;
      }
    }
  };

  extractBucketSync(media.posterEntries, postersDir, copiedMaps.posters, 'posters');
  extractBucketSync(media.announcementEntries, announcementsDir, copiedMaps.announcements, 'announcements');
  extractBucketSync(media.bannerEntries, bannersDir, copiedMaps.banners, 'banners');
  extractBucketSync(media.avatarEntries || [], avatarsDir, copiedMaps.avatars, 'avatars');

  let finalSizeBytes = buf.length;
  let restoreDetails = {};

  try {
    if (sqliteEntry) {
      const sqlRes = db.restoreFromBuffer(sqliteEntry.data);
      finalSizeBytes = sqlRes.sizeBytes;
      const totalSecs = safeCount(db, 'sections');
      const rootSecs = Number(db.prepare('SELECT COUNT(*) AS cnt FROM sections WHERE parent_id IS NULL').get()?.cnt || 0);
      const subSecs = Number(db.prepare('SELECT COUNT(*) AS cnt FROM sections WHERE parent_id IS NOT NULL').get()?.cnt || 0);
      const notificationStats = computeNotificationStatsFromDb(db);
      restoreDetails = {
        restoredSqliteEntry: sqliteEntry.name,
        sectionsCount: totalSecs,
        rootSectionsCount: rootSecs,
        subSectionsCount: subSecs,
        itemsCount: safeCount(db, 'library_items'),
        orphanItemsCount: 0,
        orphanSectionCreated: false,
        liveChannelsCount: safeCount(db, 'live_channels'),
        newsItemsCount: safeCount(db, 'news_items'),
        popupAnnouncementsCount: notificationStats.totalAnnouncements,
        promoBannersCount: notificationStats.promoBannersCount,
        notificationsCount: notificationStats.totalNotifications,
        notificationStats
      };
    } else if (normalizedJson) {
      restoreDetails = importEstra7ahJsonIntoDb(db, normalizedJson, copiedMaps);
      try {
        finalSizeBytes = (db._filePath && fs.existsSync(db._filePath))
          ? fs.statSync(db._filePath).size
          : buf.length;
      } catch (_szErr) {
        finalSizeBytes = buf.length;
      }
    }
  } catch (err) {
    rollbackDatabaseFromSafetySnapshot(db, safetySnapshot);
    throw err;
  }

  const verifiedSections = Number(restoreDetails.sectionsCount || 0);
  const verifiedRootSections = Number(restoreDetails.rootSectionsCount || 0);
  const verifiedSubSections = Number(restoreDetails.subSectionsCount || 0);
  const verifiedItems = Number(restoreDetails.itemsCount || 0);
  const orphanItemsCount = Number(restoreDetails.orphanItemsCount || 0);
  const popupAnnouncementsCount = Number(restoreDetails.popupAnnouncementsCount || 0);
  const promoBannersCount = Number(restoreDetails.promoBannersCount || 0);
  const notificationsCount = Number(restoreDetails.notificationsCount || 0);
  const orphanWarning = orphanItemsCount > 0
    ? `تنبيه: تم العثور على ${orphanItemsCount} عنصر يتيم بلا قسم مطابق وتم وضعه في قسم «محتوى مستعاد».`
    : '';
  const summaryMessage = buildRestoreSummaryMessage({
    verifiedSections,
    verifiedRootSections,
    verifiedSubSections,
    verifiedItems,
    imagesRestored,
    popupAnnouncementsCount,
    promoBannersCount,
    notificationsCount,
    orphanWarning
  });

  return {
    ok: true,
    format: 'zip',
    restoredFrom: sourceName,
    sizeBytes: finalSizeBytes,
    safetyBackupName: safetySnapshot.name,
    safetyBackupReused: Boolean(safetySnapshot.reused),
    imagesRestored,
    announcementImagesRestored,
    bannerImagesRestored,
    skippedFiles,
    sectionsCount: verifiedSections,
    rootSectionsCount: verifiedRootSections,
    subSectionsCount: verifiedSubSections,
    itemsCount: verifiedItems,
    popupAnnouncementsCount,
    promoBannersCount,
    notificationsCount,
    orphanItemsCount,
    orphanWarning,
    message: summaryMessage,
    ...restoreDetails
  };
}

const STREAM_WRITE_THRESHOLD_BYTES = 256 * 1024;
const STREAM_CHUNK_BYTES = 128 * 1024;

function yieldEventLoopTick() {
  return new Promise((resolve) => setImmediate(resolve));
}

async function computeFileSha256Async(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const rs = fs.createReadStream(filePath);
    rs.on('data', (chunk) => hash.update(chunk));
    rs.on('error', reject);
    rs.on('end', () => resolve(hash.digest('hex')));
  });
}

async function writeBufferStreaming(destPath, dataBuf) {
  if (!Buffer.isBuffer(dataBuf) || dataBuf.length < STREAM_WRITE_THRESHOLD_BYTES) {
    await fs.promises.writeFile(destPath, dataBuf);
    return;
  }
  await new Promise((resolve, reject) => {
    const ws = fs.createWriteStream(destPath);
    let offset = 0;
    let settled = false;
    const finishErr = (err) => {
      if (settled) return;
      settled = true;
      try { ws.destroy(); } catch (_e) { /* ignore */ }
      reject(err);
    };
    ws.on('error', finishErr);
    ws.on('finish', () => {
      if (settled) return;
      settled = true;
      resolve();
    });
    const pump = () => {
      while (offset < dataBuf.length) {
        const end = Math.min(offset + STREAM_CHUNK_BYTES, dataBuf.length);
        const ok = ws.write(dataBuf.subarray(offset, end));
        offset = end;
        if (!ok) {
          ws.once('drain', pump);
          return;
        }
      }
      ws.end();
    };
    pump();
  });
}

async function swapStagedFileIfChangedWithRetry(stagedFilePath, destPath, { maxRetries = 4, baseDelayMs = 60 } = {}) {
  const stagedStat = await fs.promises.stat(stagedFilePath);
  try {
    const destStat = await fs.promises.stat(destPath);
    if (destStat.isFile() && destStat.size === stagedStat.size) {
      const [h1, h2] = await Promise.all([
        computeFileSha256Async(stagedFilePath),
        computeFileSha256Async(destPath)
      ]);
      if (h1 === h2) {
        return { skippedUnchanged: true, written: false };
      }
    }
  } catch (_e) {
    // Destination doesn't exist yet
  }

  let lastErr = null;
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    try {
      await fs.promises.rename(stagedFilePath, destPath);
      return { skippedUnchanged: false, written: true };
    } catch (err) {
      lastErr = err;
      const code = err && err.code ? String(err.code) : '';
      if (code === 'EXDEV' || code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') {
        try {
          await fs.promises.copyFile(stagedFilePath, destPath);
          try { await fs.promises.unlink(stagedFilePath); } catch (_u) { /* ignore */ }
          return { skippedUnchanged: false, written: true };
        } catch (copyErr) {
          lastErr = copyErr;
        }
      } else {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, baseDelayMs * Math.pow(2, attempt)));
    }
  }
  throw lastErr || new Error(`تعذر استبدال الملف ${path.basename(destPath)}`);
}

const DISK_SPACE_SAFETY_MARGIN_BYTES = 10 * 1024 * 1024; // 10 MB headroom

async function checkSufficientDiskSpace(targetDir, requiredBytes = 0) {
  const needed = Math.max(0, Number(requiredBytes) || 0) + DISK_SPACE_SAFETY_MARGIN_BYTES;
  if (!targetDir || typeof fs.promises.statfs !== 'function') {
    return { ok: true, checked: false, requiredBytes: needed, availableBytes: null };
  }
  let probeDir = path.resolve(targetDir);
  while (probeDir && !fs.existsSync(probeDir)) {
    const parent = path.dirname(probeDir);
    if (!parent || parent === probeDir) break;
    probeDir = parent;
  }
  try {
    const stats = await fs.promises.statfs(probeDir);
    const bavail = Number(stats.bavail ?? stats.bfree ?? 0);
    const bsize = Number(stats.bsize ?? stats.frsize ?? 4096);
    if (!Number.isFinite(bavail) || !Number.isFinite(bsize) || bsize <= 0) {
      return { ok: true, checked: false, requiredBytes: needed, availableBytes: null };
    }
    const availableBytes = bavail * bsize;
    if (availableBytes < needed) {
      const availMb = Math.max(0, Math.floor(availableBytes / (1024 * 1024)));
      const needMb = Math.max(1, Math.ceil(needed / (1024 * 1024)));
      throw new Error(`المساحة المتاحة على القرص غير كافية للاستعادة (المتاح: ${availMb} MB، المطلوب تقريباً: ${needMb} MB).`);
    }
    return { ok: true, checked: true, requiredBytes: needed, availableBytes };
  } catch (err) {
    if (err && /المساحة المتاحة/.test(String(err.message || ''))) {
      throw err;
    }
    return { ok: true, checked: false, requiredBytes: needed, availableBytes: null };
  }
}

function extractSqliteFromSafetyZipBuffer(safetyZipBuf) {
  if (!isZipBuffer(safetyZipBuf)) {
    // Legacy compatibility if an external caller passed raw SQLite buffer
    if (safetyZipBuf.length >= 100 && safetyZipBuf.subarray(0, 16).equals(SQLITE_HEADER)) {
      return safetyZipBuf;
    }
    return null;
  }
  const entries = readZipEntries(safetyZipBuf, { tolerant: true });
  const dbEntry = entries.find((e) =>
    !e.isDir &&
    !e.corrupt &&
    /\.(db|sqlite|sqlite3)$/i.test(e.name) &&
    e.data.length >= 100 &&
    e.data.subarray(0, 16).equals(SQLITE_HEADER)
  );
  return dbEntry ? dbEntry.data : null;
}

function rollbackDatabaseFromSafetySnapshot(db, safetySnapshot) {
  if (!db || !safetySnapshot || !safetySnapshot.path) {
    return { rolledBack: false, reason: 'no_snapshot' };
  }
  try {
    if (!fs.existsSync(safetySnapshot.path)) {
      return { rolledBack: false, reason: 'snapshot_missing' };
    }
    const rawBuf = fs.readFileSync(safetySnapshot.path);
    const sqliteBuf = extractSqliteFromSafetyZipBuffer(rawBuf);
    if (!sqliteBuf) {
      return { rolledBack: false, reason: 'safety_sqlite_missing' };
    }
    if (typeof db.restoreFromBuffer === 'function') {
      db.restoreFromBuffer(sqliteBuf);
      return { rolledBack: true, safetyBackupName: safetySnapshot.name };
    }
    return { rolledBack: false, reason: 'no_restore_method' };
  } catch (rbErr) {
    return { rolledBack: false, reason: rbErr && rbErr.message ? rbErr.message : String(rbErr) };
  }
}

async function rollbackDatabaseFromSafetySnapshotAsync(db, safetySnapshot) {
  if (!db || !safetySnapshot || !safetySnapshot.path) {
    return { rolledBack: false, reason: 'no_snapshot' };
  }
  const tmpRollbackPath = db._filePath ? `${db._filePath}.rollback.${process.pid}.${Date.now()}.tmp` : '';
  try {
    if (!fs.existsSync(safetySnapshot.path)) {
      return { rolledBack: false, reason: 'snapshot_missing' };
    }
    const rawBuf = await fs.promises.readFile(safetySnapshot.path);
    const sqliteBuf = extractSqliteFromSafetyZipBuffer(rawBuf);
    if (!sqliteBuf) {
      return { rolledBack: false, reason: 'safety_sqlite_missing' };
    }
    if (tmpRollbackPath && typeof db.swapDatabaseFileWithRetry === 'function' && typeof db.reopenFromDisk === 'function') {
      if (typeof db.closeConnectionForSwap === 'function') {
        db.closeConnectionForSwap();
      }
      await fs.promises.writeFile(tmpRollbackPath, sqliteBuf);
      await db.swapDatabaseFileWithRetry(tmpRollbackPath, { maxRetries: 6, baseDelayMs: 80 });
      db.reopenFromDisk();
      return { rolledBack: true, safetyBackupName: safetySnapshot.name };
    }
    return rollbackDatabaseFromSafetySnapshot(db, safetySnapshot);
  } catch (rbErr) {
    try {
      if (db && !db._db && typeof db.reopenFromDisk === 'function') db.reopenFromDisk();
    } catch (_reopenErr) { /* ignore */ }
    return { rolledBack: false, reason: rbErr && rbErr.message ? rbErr.message : String(rbErr) };
  } finally {
    if (tmpRollbackPath) {
      try { if (fs.existsSync(tmpRollbackPath)) await fs.promises.unlink(tmpRollbackPath); } catch (_e) { /* ignore */ }
    }
  }
}

function collectZipMediaMetadata(dirEntries) {
  const imageHintSets = {
    secsImages: new Set(),
    secsStems: new Set(),
    extsImages: new Set(),
    extsStems: new Set()
  };
  const posterEntries = [];
  const announcementEntries = [];
  const bannerEntries = [];
  const avatarEntries = [];
  const plannedMaps = {
    posters: new Map(),
    announcements: new Map(),
    banners: new Map(),
    avatars: new Map()
  };
  const seenKeys = new Set();
  let skippedFiles = 0;

  for (const entry of dirEntries) {
    if (entry.isDir) continue;
    if (isUnsafeZipEntryPath(entry.name)) {
      skippedFiles++;
      continue;
    }
    const lowerPath = String(entry.name || '').replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
    const isAnnFolder = /(^|\/)(announcements|uploads\/announcements)\//i.test(lowerPath);
    const isBannerFolder = /(^|\/)(banners|uploads\/banners)\//i.test(lowerPath);
    const isAvatarFolder = /(^|\/)(avatars|uploads\/avatars)\//i.test(lowerPath);
    const isPosterFolder = /(^|\/)(secsimag|extsimage|posters|uploads\/posters)\//i.test(lowerPath);
    if (!isAnnFolder && !isBannerFolder && !isAvatarFolder && !isPosterFolder) continue;

    if (entry.corrupt || (entry.uncompressedSize === 0 && entry.compressedSize === 0)) {
      skippedFiles++;
      continue;
    }

    const safeFileName = sanitizeImageBaseName(entry.name);
    if (!safeFileName) {
      skippedFiles++;
      continue;
    }

    const lowerFile = safeFileName.toLowerCase();
    const stem = lowerFile.replace(/\.[^.]+$/, '');
    const normStem = normalizeTextNorm(stem);

    if (isAnnFolder) {
      if (seenKeys.has(`announcements:${lowerFile}`)) continue;
      seenKeys.add(`announcements:${lowerFile}`);
      plannedMaps.announcements.set(lowerFile, safeFileName);
      announcementEntries.push({ bucket: 'announcements', safeFileName, meta: entry });
    } else if (isBannerFolder) {
      if (seenKeys.has(`banners:${lowerFile}`)) continue;
      seenKeys.add(`banners:${lowerFile}`);
      plannedMaps.banners.set(lowerFile, safeFileName);
      bannerEntries.push({ bucket: 'banners', safeFileName, meta: entry });
    } else if (isAvatarFolder) {
      if (seenKeys.has(`avatars:${lowerFile}`)) continue;
      seenKeys.add(`avatars:${lowerFile}`);
      plannedMaps.avatars.set(lowerFile, safeFileName);
      avatarEntries.push({ bucket: 'avatars', safeFileName, meta: entry });
    } else {
      if (/(^|\/)secsimag\//i.test(lowerPath)) {
        imageHintSets.secsImages.add(lowerFile);
        if (stem) imageHintSets.secsStems.add(stem);
        if (normStem) imageHintSets.secsStems.add(normStem);
      }
      if (/(^|\/)extsimage\//i.test(lowerPath)) {
        imageHintSets.extsImages.add(lowerFile);
        if (stem) imageHintSets.extsStems.add(stem);
        if (normStem) imageHintSets.extsStems.add(normStem);
      }
      if (seenKeys.has(`posters:${lowerFile}`)) continue;
      seenKeys.add(`posters:${lowerFile}`);
      plannedMaps.posters.set(lowerFile, safeFileName);
      posterEntries.push({ bucket: 'posters', safeFileName, meta: entry });
    }
  }

  return {
    imageHintSets,
    posterEntries,
    announcementEntries,
    bannerEntries,
    avatarEntries,
    plannedMaps,
    skippedFiles
  };
}

function appendFallbackAnnouncementAndBannerMetadata(normalizedJson, mediaMeta) {
  if (!normalizedJson) return;
  const posterByLower = new Map();
  for (const p of mediaMeta.posterEntries) {
    posterByLower.set(p.safeFileName.toLowerCase(), p);
  }
  for (const ann of normalizedJson.popupAnnouncements || []) {
    const imgRaw = pickFirstString(ann, ['image_path', 'imagePath', 'image', 'imageUrl', 'image_url'], '');
    if (!imgRaw) continue;
    const base = sanitizeImageBaseName(String(imgRaw).split(/[?#]/)[0]);
    if (!base) continue;
    const low = base.toLowerCase();
    if (!mediaMeta.plannedMaps.announcements.has(low) && posterByLower.has(low)) {
      const src = posterByLower.get(low);
      mediaMeta.plannedMaps.announcements.set(low, src.safeFileName);
      mediaMeta.announcementEntries.push({ bucket: 'announcements', safeFileName: src.safeFileName, meta: src.meta });
    }
  }
  for (const slide of normalizedJson.promoBanners || []) {
    const imgRaw = pickFirstString(slide, ['image_path', 'imagePath', 'image', 'imageUrl', 'image_url'], '');
    if (!imgRaw) continue;
    const base = sanitizeImageBaseName(String(imgRaw).split(/[?#]/)[0]);
    if (!base) continue;
    const low = base.toLowerCase();
    if (!mediaMeta.plannedMaps.banners.has(low) && posterByLower.has(low)) {
      const src = posterByLower.get(low);
      mediaMeta.plannedMaps.banners.set(low, src.safeFileName);
      mediaMeta.bannerEntries.push({ bucket: 'banners', safeFileName: src.safeFileName, meta: src.meta });
    }
  }
}

async function readImageHeaderSampleAsync(filePath, maxBytes = 512) {
  const fh = await fs.promises.open(filePath, 'r');
  try {
    const buf = Buffer.alloc(maxBytes);
    const { bytesRead } = await fh.read(buf, 0, maxBytes, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

/**
 * 5-Stage Non-Blocking Streaming ZIP Restore Pipeline with Independent Stage Timeouts,
 * Lock Retry, Stage Diagnostics (`extraction -> db-checkpoint -> pre-restore-zip -> swap -> reopen`),
 * and Automatic Rollback to `pre-restore-*.zip`.
 *
 * Heavy disk scanning & library sync is NEVER executed inside this pipeline — it runs
 * asynchronously as a Background Job after `reopen` returns immediately.
 */
async function restoreZipBackupBufferAsync(db, backupsDir, buffer, sourceName = 'upload.zip', options = {}) {
  const buf = assertZipOnlyBackupInput(buffer, sourceName);
  const report = typeof options.onProgress === 'function' ? options.onProgress : () => {};
  const t0 = Date.now();
  const stageTimeouts = {
    ...DEFAULT_RESTORE_STAGE_TIMEOUTS_MS,
    ...(options.stageTimeouts && typeof options.stageTimeouts === 'object' ? options.stageTimeouts : {}),
    ...(options.stageTimeoutsMs && typeof options.stageTimeoutsMs === 'object' ? options.stageTimeoutsMs : {})
  };
  const stageLog = [];
  const stageTimingsMs = {};
  let currentStage = 'extraction';

  const snapshotStageLog = () => stageLog.map((s) => ({ ...s }));
  const emitProgress = (payload) => {
    report({
      ...payload,
      stageLog: snapshotStageLog()
    });
  };

  async function runStage(stageName, startPercent, startMessage, workFn) {
    currentStage = stageName;
    const timeoutMs = Math.max(50, Number(stageTimeouts[stageName]) || 30000);
    const startedAtMs = Date.now();
    const record = {
      stage: stageName,
      status: 'running',
      startedAt: new Date(startedAtMs).toISOString(),
      finishedAt: '',
      durationMs: 0,
      timeoutMs,
      message: startMessage
    };
    stageLog.push(record);
    emitProgress({ stage: stageName, percent: startPercent, message: startMessage });
    await yieldEventLoopTick();

    let stageTimedOut = false;
    let timer = null;
    const checkAbort = () => {
      if (stageTimedOut) {
        const abortErr = new Error(`انتهت مهلة مرحلة الاستعادة (${stageName}) بعد ${Math.max(1, Math.round(timeoutMs / 1000))} ثانية.`);
        abortErr.stage = stageName;
        abortErr.code = 'STAGE_TIMEOUT';
        throw abortErr;
      }
    };

    const timeoutPromise = new Promise((_resolve, reject) => {
      timer = setTimeout(() => {
        stageTimedOut = true;
        const err = new Error(`انتهت مهلة مرحلة الاستعادة (${stageName}) بعد ${Math.max(1, Math.round(timeoutMs / 1000))} ثانية.`);
        err.stage = stageName;
        err.code = 'STAGE_TIMEOUT';
        reject(err);
      }, timeoutMs);
    });

    try {
      const result = await Promise.race([workFn(checkAbort), timeoutPromise]);
      const elapsed = Date.now() - startedAtMs;
      record.status = 'completed';
      record.finishedAt = new Date().toISOString();
      record.durationMs = elapsed;
      stageTimingsMs[stageName] = elapsed;
      return result;
    } catch (err) {
      const elapsed = Date.now() - startedAtMs;
      record.status = 'failed';
      record.finishedAt = new Date().toISOString();
      record.durationMs = elapsed;
      record.error = err && err.message ? err.message : String(err);
      stageTimingsMs[stageName] = elapsed;
      if (err && typeof err === 'object' && !err.stage) {
        err.stage = stageName;
      }
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  const { postersDir, uploadsDir, announcementsDir, bannersDir, avatarsDir } = resolveRestoreTargetDirs(options);
  const stagingRootBase = db && db._filePath ? path.dirname(path.resolve(db._filePath)) : path.resolve(backupsDir);
  const stagingDir = path.join(stagingRootBase, `.alkamel-restore-stage-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);

  let safetySnapshot = null;
  let dbSwapped = false;
  let skippedFiles = 0;
  let imagesRestored = 0;
  let imagesWritten = 0;
  let imagesSkippedUnchanged = 0;
  let announcementImagesRestored = 0;
  let bannerImagesRestored = 0;
  let finalSizeBytes = buf.length;
  let restoreDetails = {};

  try {
    // =========================================================================
    // STAGE 1: extraction — Inspect ZIP, verify disk space, stream-extract to temp staging dir & validate integrity
    // =========================================================================
    const extractedState = await runStage(
      'extraction',
      8,
      'المرحلة 1/5 (extraction): فحص الأرشيف واستخراج الملفات بالتدفق إلى مجلد مؤقت...',
      async (checkAbort) => {
        if (typeof options.beforeStageHook === 'function') {
          await options.beforeStageHook('extraction');
        }
        checkAbort();
        const inspected = inspectZipDirectory(buf, { tolerant: true });
        const dirEntries = inspected.entries || [];
        if (dirEntries.length === 0) {
          throw new Error('أرشيف ZIP فارغ ولا يحتوي على بيانات للاستعادة.');
        }

        const spaceCheckDir = uploadsDir || postersDir || backupsDir || stagingRootBase;
        await checkSufficientDiskSpace(spaceCheckDir, inspected.totalUncompressedBytes);
        await fs.promises.mkdir(stagingDir, { recursive: true });

        const jsonMeta = dirEntries.find((e) => !e.isDir && /(^|\/)db\/estra7ah\.json$/i.test(e.name))
          || dirEntries.find((e) => !e.isDir && /(^|\/)estra7ah\.json$/i.test(e.name));
        const annJsonMeta = dirEntries.find((e) => !e.isDir && /(^|\/)db\/announcements\.json$/i.test(e.name))
          || dirEntries.find((e) => !e.isDir && /(^|\/)announcements\.json$/i.test(e.name));
        const notifJsonMeta = dirEntries.find((e) => !e.isDir && /(^|\/)db\/notifications\.json$/i.test(e.name))
          || dirEntries.find((e) => !e.isDir && /(^|\/)notifications\.json$/i.test(e.name));
        const sqliteCandidateMetas = dirEntries.filter((e) => !e.isDir && !e.corrupt && /\.(db|sqlite|sqlite3)$/i.test(e.name));

        // Prefer embedded db/magazine.db (exact SQLite binary snapshot) when present & valid
        let stagedSqlitePath = '';
        let stagedSqliteName = '';
        let stagedSqliteBuf = null;
        for (let idx = 0; idx < sqliteCandidateMetas.length; idx++) {
          checkAbort();
          const cand = sqliteCandidateMetas[idx];
          const destDbStage = path.join(stagingDir, 'db', `incoming-${idx}.db`);
          const res = await extractZipEntryToFileStreaming(buf, cand, destDbStage, { tolerant: true });
          if (!res.corrupt && res.destPath && res.size >= 100) {
            const candidateBuf = await fs.promises.readFile(res.destPath);
            if (candidateBuf.length >= 100 && candidateBuf.subarray(0, 16).equals(SQLITE_HEADER)) {
              if (typeof db.validateBuffer === 'function') {
                try {
                  db.validateBuffer(candidateBuf);
                  stagedSqlitePath = res.destPath;
                  stagedSqliteName = cand.name;
                  stagedSqliteBuf = candidateBuf;
                  break;
                } catch (sqlErr) {
                  if (!jsonMeta) throw sqlErr;
                }
              } else {
                stagedSqlitePath = res.destPath;
                stagedSqliteName = cand.name;
                stagedSqliteBuf = candidateBuf;
                break;
              }
            }
          }
        }

        let stagedJsonBuf = null;
        if (!stagedSqlitePath && jsonMeta) {
          checkAbort();
          const destJsonStage = path.join(stagingDir, 'db', 'estra7ah.json');
          const jRes = await extractZipEntryToFileStreaming(buf, jsonMeta, destJsonStage, { tolerant: true });
          if (jRes.corrupt || !jRes.destPath || jRes.size === 0) {
            throw new Error('ملف db/estra7ah.json داخل الأرشيف تالف أو فارغ.');
          }
          stagedJsonBuf = await fs.promises.readFile(jRes.destPath);
        }

        if (!stagedSqlitePath && !stagedJsonBuf) {
          throw new Error('أرشيف ZIP غير صالح: لم يتم العثور على magazine.db أو db/estra7ah.json سليم داخل الأرشيف.');
        }

        const media = collectZipMediaMetadata(dirEntries);
        let localSkipped = media.skippedFiles;
        let normalizedJson = null;

        if (!stagedSqlitePath && stagedJsonBuf) {
          const parsedJson = parseEstra7ahJsonBuffer(stagedJsonBuf);
          normalizedJson = normalizeIncomingPayload(parsedJson, media.imageHintSets);
          const auxEntries = [];
          if (annJsonMeta) {
            const p = path.join(stagingDir, 'db', 'announcements.json');
            const r = await extractZipEntryToFileStreaming(buf, annJsonMeta, p, { tolerant: true });
            auxEntries.push({
              name: annJsonMeta.name,
              isDir: false,
              corrupt: r.corrupt,
              data: (!r.corrupt && r.destPath) ? await fs.promises.readFile(r.destPath) : Buffer.alloc(0)
            });
          }
          if (notifJsonMeta) {
            const p = path.join(stagingDir, 'db', 'notifications.json');
            const r = await extractZipEntryToFileStreaming(buf, notifJsonMeta, p, { tolerant: true });
            auxEntries.push({
              name: notifJsonMeta.name,
              isDir: false,
              corrupt: r.corrupt,
              data: (!r.corrupt && r.destPath) ? await fs.promises.readFile(r.destPath) : Buffer.alloc(0)
            });
          }
          const { skippedAux } = mergeAuxiliaryNotificationFiles(auxEntries, normalizedJson);
          localSkipped += skippedAux;
          appendFallbackAnnouncementAndBannerMetadata(normalizedJson, media);

          const totalMapped =
            normalizedJson.sections.length +
            normalizedJson.items.length +
            normalizedJson.extensions.length +
            normalizedJson.liveChannels.length +
            normalizedJson.newsItems.length +
            normalizedJson.popupAnnouncements.length +
            normalizedJson.promoBanners.length +
            normalizedJson.notifications.length;

          if (
            totalMapped <= 0 &&
            !normalizedJson.hasPopupAnnouncements &&
            !normalizedJson.hasPromoBanners &&
            !normalizedJson.hasNotifications
          ) {
            const keysHint = normalizedJson.detectedTopKeys.length > 0
              ? ` (المفاتيح المكتشفة في الملف: ${normalizedJson.detectedTopKeys.join(', ')})`
              : '';
            throw new Error(`ملف db/estra7ah.json لا يحتوي على أي أقسام أو عناصر قابلة للاستعادة${keysHint}.`);
          }
        }

        // Stream-extract ALL valid image files directly into temp staging folders
        const mediaQueue = [];
        if (postersDir) for (const img of media.posterEntries) mediaQueue.push({ ...img, targetDir: postersDir });
        if (announcementsDir) for (const img of media.announcementEntries) mediaQueue.push({ ...img, targetDir: announcementsDir });
        if (bannersDir) for (const img of media.bannerEntries) mediaQueue.push({ ...img, targetDir: bannersDir });
        if (avatarsDir && Array.isArray(media.avatarEntries)) for (const img of media.avatarEntries) mediaQueue.push({ ...img, targetDir: avatarsDir });

        const stagedImages = [];
        const totalMedia = mediaQueue.length;
        for (let i = 0; i < totalMedia; i++) {
          checkAbort();
          const img = mediaQueue[i];
          const stagedImgPath = path.join(stagingDir, 'media', img.bucket, `${i}_${img.safeFileName}`);
          const exRes = await extractZipEntryToFileStreaming(buf, img.meta, stagedImgPath, { tolerant: true });
          if (exRes.corrupt || !exRes.destPath || exRes.size === 0) {
            localSkipped++;
          } else {
            const headerSample = await readImageHeaderSampleAsync(exRes.destPath, 512);
            if (!isValidImageBuffer(img.safeFileName, headerSample)) {
              localSkipped++;
              try { await fs.promises.unlink(exRes.destPath); } catch (_e) { /* ignore */ }
            } else {
              stagedImages.push({
                bucket: img.bucket,
                safeFileName: img.safeFileName,
                targetDir: img.targetDir,
                stagedPath: exRes.destPath
              });
            }
          }
          if ((i + 1) % 6 === 0 || i + 1 === totalMedia) {
            const pct = 14 + Math.round(((i + 1) / Math.max(1, totalMedia)) * 26);
            emitProgress({
              stage: 'extraction',
              percent: Math.min(40, pct),
              processed: i + 1,
              total: totalMedia,
              currentFile: img.safeFileName,
              message: `المرحلة 1/5 (extraction): استخراج متدفق للملفات (${i + 1} / ${totalMedia})...`
            });
            await yieldEventLoopTick();
          }
        }

        return {
          stagedSqlitePath,
          stagedSqliteName,
          stagedSqliteBuf,
          normalizedJson,
          media,
          stagedImages,
          skippedFiles: localSkipped
        };
      }
    );

    skippedFiles = extractedState.skippedFiles;

    // =========================================================================
    // STAGE 2: db-checkpoint — Checkpoint live SQLite/WAL, export live state & build final staged DB off-live
    // =========================================================================
    const checkpointState = await runStage(
      'db-checkpoint',
      44,
      'المرحلة 2/5 (db-checkpoint): تنفيذ WAL Checkpoint وتجهيز قاعدة البيانات المستعادة بأمان...',
      async (checkAbort) => {
        if (typeof options.beforeStageHook === 'function') {
          await options.beforeStageHook('db-checkpoint');
        }
        checkAbort();

        const cp = typeof db.checkpointAndPrepareSwap === 'function'
          ? db.checkpointAndPrepareSwap()
          : { liveBuffer: db.exportBuffer(), filePath: db._filePath };
        const liveDbBuffer = cp.liveBuffer;
        const livePayload = buildEstra7ahExportPayload(db);

        const stagedFinalDbPath = path.join(stagingDir, 'magazine.final.db');
        let preSwapDetails = {};

        if (extractedState.stagedSqliteBuf) {
          checkAbort();
          if (typeof db.createStagingClone === 'function') {
            const migrated = db.createStagingClone(extractedState.stagedSqliteBuf, stagedFinalDbPath);
            try {
              migrated.persist(true);
            } finally {
              migrated.close();
            }
          } else {
            await writeBufferStreaming(stagedFinalDbPath, extractedState.stagedSqliteBuf);
          }
          preSwapDetails = { restoredSqliteEntry: extractedState.stagedSqliteName };
        } else if (extractedState.normalizedJson) {
          checkAbort();
          const plannedForImport = {
            posters: postersDir ? extractedState.media.plannedMaps.posters : new Map(),
            announcements: announcementsDir ? extractedState.media.plannedMaps.announcements : new Map(),
            banners: bannersDir ? extractedState.media.plannedMaps.banners : new Map()
          };
          if (typeof db.createStagingClone === 'function') {
            const stagedAdapter = db.createStagingClone(liveDbBuffer, stagedFinalDbPath);
            try {
              preSwapDetails = importEstra7ahJsonIntoDb(stagedAdapter, extractedState.normalizedJson, plannedForImport);
              stagedAdapter.persist(true);
            } finally {
              stagedAdapter.close();
            }
          } else {
            preSwapDetails = importEstra7ahJsonIntoDb(db, extractedState.normalizedJson, plannedForImport);
            await writeBufferStreaming(stagedFinalDbPath, db.exportBuffer());
          }
        }

        if (!fs.existsSync(stagedFinalDbPath)) {
          throw new Error('تعذر تجهيز ملف magazine.db النهائي داخل المجلد المؤقت.');
        }

        return {
          liveDbBuffer,
          livePayload,
          stagedFinalDbPath,
          preSwapDetails
        };
      }
    );

    restoreDetails = { ...checkpointState.preSwapDetails };

    // =========================================================================
    // STAGE 3: pre-restore-zip — Create/reuse automatic pre-restore-*.zip safety package
    // =========================================================================
    safetySnapshot = await runStage(
      'pre-restore-zip',
      56,
      'المرحلة 3/5 (pre-restore-zip): حفظ نسخة الأمان التلقائية بصيغة ZIP قبل الاستبدال...',
      async (checkAbort) => {
        if (typeof options.beforeStageHook === 'function') {
          await options.beforeStageHook('pre-restore-zip');
        }
        checkAbort();
        const snap = createSafetyPreRestoreSnapshot(db, backupsDir, {
          liveDbBuffer: checkpointState.liveDbBuffer,
          livePayload: checkpointState.livePayload
        });
        if (!snap || !snap.path || !fs.existsSync(snap.path)) {
          throw new Error('تعذر التحقق من حفظ حزمة الأمان التلقائية (pre-restore-*.zip).');
        }
        return snap;
      }
    );

    // =========================================================================
    // STAGE 4: swap — Close SQLite handle, atomically swap magazine.db with lock retry & swap staged images
    // =========================================================================
    await runStage(
      'swap',
      66,
      'المرحلة 4/5 (swap): إغلاق اتصال القاعدة واستبدال magazine.db والبوسترات بأمان...',
      async (checkAbort) => {
        if (typeof options.beforeStageHook === 'function') {
          await options.beforeStageHook('swap');
        }
        checkAbort();

        if (typeof db.closeConnectionForSwap === 'function') {
          db.closeConnectionForSwap();
        }
        if (typeof db.swapDatabaseFileWithRetry === 'function') {
          await db.swapDatabaseFileWithRetry(checkpointState.stagedFinalDbPath, { maxRetries: 6, baseDelayMs: 80 });
        } else {
          const finalBuf = await fs.promises.readFile(checkpointState.stagedFinalDbPath);
          db.restoreFromBuffer(finalBuf);
        }
        dbSwapped = true;

        // Swap staged images into upload directories (skipping unchanged files, retrying on file locks)
        const stagedImages = extractedState.stagedImages || [];
        let failedImageWrites = 0;
        let lastWriteErrorMsg = '';
        if (stagedImages.length > 0) {
          const dirsToEnsure = new Set(stagedImages.map((q) => q.targetDir));
          for (const d of dirsToEnsure) {
            try {
              await fs.promises.mkdir(d, { recursive: true });
            } catch (mkdirErr) {
              throw new Error(`تعذر إنشاء مجلد استخراج الصور (${path.basename(d)}): ${mkdirErr.message}`);
            }
          }

          const totalImages = stagedImages.length;
          emitProgress({
            stage: 'swap',
            percent: 70,
            processed: 0,
            total: totalImages,
            message: `المرحلة 4/5 (swap): استبدال الصور والبوسترات (0 / ${totalImages})...`
          });

          for (let i = 0; i < totalImages; i++) {
            checkAbort();
            const img = stagedImages[i];
            const destPath = resolveSafeExtractionPath(img.targetDir, img.safeFileName);
            if (!destPath) {
              skippedFiles++;
            } else {
              try {
                const writeRes = await swapStagedFileIfChangedWithRetry(img.stagedPath, destPath);
                imagesRestored++;
                if (writeRes.skippedUnchanged) imagesSkippedUnchanged++;
                else imagesWritten++;
                if (img.bucket === 'announcements') announcementImagesRestored++;
                else if (img.bucket === 'banners') bannerImagesRestored++;
              } catch (writeErr) {
                skippedFiles++;
                failedImageWrites++;
                lastWriteErrorMsg = writeErr && writeErr.message ? writeErr.message : String(writeErr);
              }
            }
            const progressStep = totalImages <= 25 ? 1 : 5;
            if ((i + 1) % progressStep === 0 || i + 1 === totalImages) {
              const pct = 70 + Math.round(((i + 1) / totalImages) * 18);
              emitProgress({
                stage: 'swap',
                percent: Math.min(88, pct),
                processed: i + 1,
                total: totalImages,
                currentFile: img.safeFileName,
                message: `المرحلة 4/5 (swap): استبدال الصور والبوسترات (${i + 1} / ${totalImages})${imagesSkippedUnchanged > 0 ? ` — تخطي ${imagesSkippedUnchanged} مطابقة` : ''}...`
              });
              await yieldEventLoopTick();
            }
          }

          if (stagedImages.length > 0 && failedImageWrites === stagedImages.length) {
            throw new Error(`تعذر استبدال الصور والبنرات على القرص (${failedImageWrites} / ${stagedImages.length}): ${lastWriteErrorMsg || 'ملف مقفل أو خطأ كتابة'}`);
          }
        }

        // Optional test/fault-injection hook for verifying automatic rollback behavior
        if (typeof options.afterDbImportHook === 'function') {
          await options.afterDbImportHook({ db, safetySnapshot, restoreDetails, stage: 'swap' });
        }
      }
    );

    // =========================================================================
    // STAGE 5: reopen — Reopen magazine.db from disk, verify integrity & counts immediately
    // =========================================================================
    await runStage(
      'reopen',
      92,
      'المرحلة 5/5 (reopen): إعادة فتح قاعدة البيانات والتحقق من سلامتها...',
      async (checkAbort) => {
        if (typeof options.beforeStageHook === 'function') {
          await options.beforeStageHook('reopen');
        }
        checkAbort();
        if (typeof db.reopenFromDisk === 'function') {
          const reopenRes = db.reopenFromDisk();
          finalSizeBytes = reopenRes.sizeBytes || finalSizeBytes;
        } else if (typeof db.reloadFromDisk === 'function') {
          const reloadRes = db.reloadFromDisk();
          finalSizeBytes = reloadRes.sizeBytes || finalSizeBytes;
        }

        const totalSecs = safeCount(db, 'sections');
        const rootSecs = Number(db.prepare('SELECT COUNT(*) AS cnt FROM sections WHERE parent_id IS NULL').get()?.cnt || 0);
        const subSecs = Number(db.prepare('SELECT COUNT(*) AS cnt FROM sections WHERE parent_id IS NOT NULL').get()?.cnt || 0);
        const totalItems = safeCount(db, 'library_items');
        const notificationStats = computeNotificationStatsFromDb(db);
        restoreDetails = {
          ...restoreDetails,
          sectionsCount: totalSecs,
          rootSectionsCount: rootSecs,
          subSectionsCount: subSecs,
          itemsCount: totalItems,
          orphanItemsCount: Number(restoreDetails.orphanItemsCount || 0),
          orphanSectionCreated: Boolean(restoreDetails.orphanSectionCreated),
          liveChannelsCount: safeCount(db, 'live_channels'),
          newsItemsCount: safeCount(db, 'news_items'),
          popupAnnouncementsCount: notificationStats.totalAnnouncements,
          promoBannersCount: notificationStats.promoBannersCount,
          notificationsCount: notificationStats.totalNotifications,
          notificationStats
        };
      }
    );
  } catch (restoreErr) {
    const failedStage = (restoreErr && restoreErr.stage) ? String(restoreErr.stage) : currentStage;
    let rolledBack = false;
    if ((dbSwapped || failedStage === 'swap' || failedStage === 'reopen') && safetySnapshot && safetySnapshot.path) {
      emitProgress({
        stage: 'rollback',
        failedStage,
        percent: 90,
        message: `تعطلت المرحلة (${failedStage}) — جاري التراجع التلقائي إلى نسخة الأمان (${safetySnapshot.name})...`
      });
      const rb = await rollbackDatabaseFromSafetySnapshotAsync(db, safetySnapshot);
      rolledBack = Boolean(rb.rolledBack);
    } else if (db && !db._db && typeof db.reopenFromDisk === 'function') {
      // Ensure live DB connection is ALWAYS reopened if swap failed before replacing disk file
      try { db.reopenFromDisk(); } catch (_reopenErr) {
        if (safetySnapshot && safetySnapshot.path) {
          const rb = await rollbackDatabaseFromSafetySnapshotAsync(db, safetySnapshot);
          rolledBack = Boolean(rb.rolledBack);
        }
      }
    }

    const baseMsg = restoreErr && restoreErr.message ? restoreErr.message : 'فشلت عملية الاستعادة.';
    const stageTag = `[مرحلة: ${failedStage}]`;
    const rollbackNote = rolledBack
      ? ` (تم التراجع التلقائي إلى نسخة الأمان ${safetySnapshot.name} بأمان).`
      : '';
    const finalMsg = `${stageTag} ${baseMsg}${rollbackNote}`;
    emitProgress({
      stage: 'error',
      failedStage,
      percent: 100,
      message: finalMsg,
      done: true,
      error: finalMsg,
      rolledBack,
      safetyBackupName: safetySnapshot ? safetySnapshot.name : ''
    });
    const wrapped = new Error(finalMsg);
    wrapped.stage = failedStage;
    wrapped.failedStage = failedStage;
    wrapped.stageLog = snapshotStageLog();
    wrapped.stageTimingsMs = { ...stageTimingsMs };
    wrapped.rolledBack = rolledBack;
    wrapped.safetyBackupName = safetySnapshot ? safetySnapshot.name : '';
    throw wrapped;
  } finally {
    try {
      if (fs.existsSync(stagingDir)) {
        await fs.promises.rm(stagingDir, { recursive: true, force: true });
      }
    } catch (_cleanupErr) { /* best-effort */ }
  }

  const verifiedSections = Number(restoreDetails.sectionsCount || 0);
  const verifiedRootSections = Number(restoreDetails.rootSectionsCount || 0);
  const verifiedSubSections = Number(restoreDetails.subSectionsCount || 0);
  const verifiedItems = Number(restoreDetails.itemsCount || 0);
  const orphanItemsCount = Number(restoreDetails.orphanItemsCount || 0);
  const popupAnnouncementsCount = Number(restoreDetails.popupAnnouncementsCount || 0);
  const promoBannersCount = Number(restoreDetails.promoBannersCount || 0);
  const notificationsCount = Number(restoreDetails.notificationsCount || 0);
  const orphanWarning = orphanItemsCount > 0
    ? `تنبيه: تم العثور على ${orphanItemsCount} عنصر يتيم بلا قسم مطابق وتم وضعه في قسم «محتوى مستعاد».`
    : '';
  const elapsedMs = Date.now() - t0;
  const summaryMessage = buildRestoreSummaryMessage({
    verifiedSections,
    verifiedRootSections,
    verifiedSubSections,
    verifiedItems,
    imagesRestored,
    popupAnnouncementsCount,
    promoBannersCount,
    notificationsCount,
    orphanWarning
  });

  emitProgress({
    stage: 'reopen',
    percent: 98,
    message: 'تمت إعادة فتح قاعدة البيانات والتحقق منها بنجاح — جاري إتمام الاستجابة...'
  });

  return {
    ok: true,
    format: 'zip',
    streamingExtraction: true,
    restoredFrom: sourceName,
    sizeBytes: finalSizeBytes,
    elapsedMs,
    stageLog: snapshotStageLog(),
    stageTimingsMs: { ...stageTimingsMs },
    safetyBackupName: safetySnapshot.name,
    safetyBackupReused: Boolean(safetySnapshot.reused),
    imagesRestored,
    imagesWritten,
    imagesSkippedUnchanged,
    announcementImagesRestored,
    bannerImagesRestored,
    skippedFiles,
    sectionsCount: verifiedSections,
    rootSectionsCount: verifiedRootSections,
    subSectionsCount: verifiedSubSections,
    itemsCount: verifiedItems,
    popupAnnouncementsCount,
    promoBannersCount,
    notificationsCount,
    orphanItemsCount,
    orphanWarning,
    message: summaryMessage,
    ...restoreDetails
  };
}

function restoreBackupBuffer(db, backupsDir, buffer, sourceName = 'upload.zip', options = {}) {
  const buf = assertZipOnlyBackupInput(buffer, sourceName);
  return restoreZipBackupBuffer(db, backupsDir, buf, sourceName, options);
}

async function restoreBackupBufferAsync(db, backupsDir, buffer, sourceName = 'upload.zip', options = {}) {
  const buf = assertZipOnlyBackupInput(buffer, sourceName);
  return restoreZipBackupBufferAsync(db, backupsDir, buf, sourceName, options);
}

function restoreBackupSnapshot(db, backupsDir, fileName, options = {}) {
  const cleanName = String(fileName || '').trim();
  if (DISALLOWED_DB_EXT_RE.test(cleanName) || !BACKUP_FILE_EXT_RE.test(cleanName)) {
    throw new Error('صيغة .db لم تعد مدعومة — يرجى اختيار نسخة احتياطية بصيغة .zip فقط.');
  }
  const extraDirs = Array.isArray(options.extraDirs) ? options.extraDirs : [];
  const resolved = resolveSafeBackupPathInDirs(backupsDir, cleanName, {
    extraDirs,
    sourceId: String(options.sourceId || ''),
    relPath: String(options.relPath || '')
  });
  const fullPath = resolved ? resolved.fullPath : resolveSafeBackupPath(backupsDir, cleanName);
  if (!fullPath || !fs.existsSync(fullPath)) {
    throw new Error('ملف النسخة الاحتياطية المطلوب غير موجود.');
  }
  const buffer = fs.readFileSync(fullPath);
  return restoreBackupBuffer(db, backupsDir, buffer, path.basename(fullPath), options);
}

async function restoreBackupSnapshotAsync(db, backupsDir, fileName, options = {}) {
  const cleanName = String(fileName || '').trim();
  if (DISALLOWED_DB_EXT_RE.test(cleanName) || !BACKUP_FILE_EXT_RE.test(cleanName)) {
    throw new Error('صيغة .db لم تعد مدعومة — يرجى اختيار نسخة احتياطية بصيغة .zip فقط.');
  }
  const extraDirs = Array.isArray(options.extraDirs) ? options.extraDirs : [];
  const resolved = resolveSafeBackupPathInDirs(backupsDir, cleanName, {
    extraDirs,
    sourceId: String(options.sourceId || ''),
    relPath: String(options.relPath || '')
  });
  const fullPath = resolved ? resolved.fullPath : resolveSafeBackupPath(backupsDir, cleanName);
  if (!fullPath || !fs.existsSync(fullPath)) {
    throw new Error('ملف النسخة الاحتياطية المطلوب غير موجود.');
  }
  const buffer = await fs.promises.readFile(fullPath);
  return restoreBackupBufferAsync(db, backupsDir, buffer, path.basename(fullPath), options);
}

module.exports = {
  DEFAULT_RESTORE_STAGE_TIMEOUTS_MS,
  isSafeBackupFileName,
  resolveSafeBackupPath,
  resolveSafeBackupPathInDirs,
  normalizeBackupRootEntries,
  classifyBackupFileName,
  checkSufficientDiskSpace,
  rollbackDatabaseFromSafetySnapshot,
  rollbackDatabaseFromSafetySnapshotAsync,
  listBackupSnapshots,
  createBackupSnapshot,
  createSafetyPreRestoreSnapshot,
  createZipBackupSnapshot,
  deleteBackupSnapshot,
  restoreZipBackupBuffer,
  restoreZipBackupBufferAsync,
  restoreBackupBuffer,
  restoreBackupBufferAsync,
  restoreBackupSnapshot,
  restoreBackupSnapshotAsync
};
