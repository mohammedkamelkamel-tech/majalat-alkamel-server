'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { isZipBuffer, createZipBuffer, readZipEntries } = require('../lib/zip-archive');

const SAFE_BACKUP_NAME_RE = /^[a-zA-Z0-9._-]{3,160}\.(db|zip)$/i;
const PRE_RESTORE_NAME_RE = /^(alkamel-)?pre-restore-/i;
const SQLITE_HEADER = Buffer.from('SQLite format 3\0', 'ascii');
const MAX_STORED_BACKUPS = 40;
const MAX_PRE_RESTORE_BACKUPS = 2;
const PRE_RESTORE_DEDUP_WINDOW_MS = 5 * 60 * 1000;
const ALLOWED_IMAGE_EXT_RE = /\.(jpg|jpeg|png|webp|gif|bmp|svg|ico|avif)$/i;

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
  'global_stream_speed_kbps',
  'global_download_speed_kbps'
]);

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

function resolveSafeBackupPath(backupsDir, fileName) {
  const clean = path.basename(String(fileName || '').trim());
  if (!SAFE_BACKUP_NAME_RE.test(clean)) return null;
  const resolvedDir = path.resolve(backupsDir);
  const fullPath = path.resolve(resolvedDir, clean);
  if (!fullPath.startsWith(resolvedDir + path.sep)) return null;
  return fullPath;
}

function classifyBackupFileName(name) {
  const clean = path.basename(String(name || '').trim());
  const ext = path.extname(clean).toLowerCase();
  const isZip = ext === '.zip';
  const isPreRestore = !isZip && PRE_RESTORE_NAME_RE.test(clean);
  const format = isZip ? 'zip' : 'db';
  const formatLabel = isZip ? 'ZIP' : (isPreRestore ? 'نسخة أمان (DB)' : 'SQLite');
  return {
    extension: ext || (isZip ? '.zip' : '.db'),
    format,
    formatLabel,
    isPreRestore
  };
}

function listBackupSnapshots(backupsDir) {
  const resolvedDir = path.resolve(backupsDir);
  fs.mkdirSync(resolvedDir, { recursive: true });
  const files = fs.readdirSync(resolvedDir).filter((name) => SAFE_BACKUP_NAME_RE.test(name));
  return files
    .map((name) => {
      const full = path.join(resolvedDir, name);
      const stat = fs.statSync(full);
      const meta = classifyBackupFileName(name);
      return {
        name,
        extension: meta.extension,
        format: meta.format,
        formatLabel: meta.formatLabel,
        isPreRestore: meta.isPreRestore,
        sizeBytes: stat.size,
        createdAt: stat.mtime.toISOString()
      };
    })
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.name.localeCompare(a.name));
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

function pruneExcessPreRestoreBackups(backupsDir, maxSafety = MAX_PRE_RESTORE_BACKUPS) {
  try {
    const preList = listBackupSnapshots(backupsDir).filter((s) => s.isPreRestore);
    if (preList.length <= maxSafety) return;
    for (const item of preList.slice(maxSafety)) {
      const target = resolveSafeBackupPath(backupsDir, item.name);
      if (target && fs.existsSync(target)) {
        try { fs.unlinkSync(target); } catch (_e) { /* ignore */ }
      }
    }
  } catch (_e) { /* ignore */ }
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

  const meta = classifyBackupFileName(fileName);
  return {
    name: fileName,
    extension: meta.extension,
    format: meta.format,
    formatLabel: meta.formatLabel,
    isPreRestore: meta.isPreRestore,
    path: fullPath,
    sizeBytes: buffer.length,
    createdAt: new Date().toISOString()
  };
}

/**
 * Creates (or reuses) a pre-restore safety snapshot cleanly:
 * - Called ONLY after the incoming restore archive/DB passes full validation
 * - Reuses an identical recent pre-restore snapshot within 5 minutes (same SHA-256)
 *   to prevent flooding backups/ on repeated restore attempts
 * - Caps stored pre-restore safety files to MAX_PRE_RESTORE_BACKUPS (2)
 */
function createSafetyPreRestoreSnapshot(db, backupsDir) {
  const resolvedDir = path.resolve(backupsDir);
  fs.mkdirSync(resolvedDir, { recursive: true });
  db.persist(true);

  const currentBuf = db.exportBuffer();
  const currentHash = crypto.createHash('sha256').update(currentBuf).digest('hex');
  const nowMs = Date.now();

  const existingPre = listBackupSnapshots(resolvedDir).filter((s) => s.isPreRestore);
  for (const prev of existingPre) {
    const prevTime = Date.parse(prev.createdAt) || 0;
    if (nowMs - prevTime <= PRE_RESTORE_DEDUP_WINDOW_MS && prev.sizeBytes === currentBuf.length) {
      const prevPath = resolveSafeBackupPath(resolvedDir, prev.name);
      if (prevPath && fs.existsSync(prevPath)) {
        try {
          const prevHash = crypto.createHash('sha256').update(fs.readFileSync(prevPath)).digest('hex');
          if (prevHash === currentHash) {
            pruneExcessPreRestoreBackups(resolvedDir);
            return {
              ...prev,
              path: prevPath,
              reused: true
            };
          }
        } catch (_e) { /* continue */ }
      }
    }
  }

  const snap = createBackupSnapshot(db, resolvedDir, 'pre-restore');
  pruneExcessPreRestoreBackups(resolvedDir);
  return snap;
}

function deleteBackupSnapshot(backupsDir, fileName) {
  const fullPath = resolveSafeBackupPath(backupsDir, fileName);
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

  const totalSectionViews = sections.reduce((sum, s) => sum + (Number(s.views) || 0), 0);
  const totalItemViews = items.reduce((sum, it) => sum + (Number(it.views) || 0), 0);

  return {
    format: 'alkamel-straha-backup',
    version: '2.1.0',
    appName: 'استراحة الكامل',
    exportedAt: new Date().toISOString(),
    settings,
    sections,
    libraryPaths,
    items,
    liveChannels,
    newsItems,
    counters: {
      sectionsCount: sections.length,
      itemsCount: items.length,
      liveChannelsCount: liveChannels.length,
      newsItemsCount: newsItems.length,
      totalSectionViews,
      totalItemViews
    }
  };
}

/**
 * Exports a portable ZIP backup bundle:
 *  - db/estra7ah.json
 *  - SecsImag/ (section & poster images)
 *  - ExtsImage/ (extension/extra/announcement/avatar images)
 * Named: Alkamel-Straha-Backup-YYYY-MM-DD-<timestamp>.zip
 */
function createZipBackupSnapshot(db, backupsDir, options = {}) {
  const resolvedDir = path.resolve(backupsDir);
  fs.mkdirSync(resolvedDir, { recursive: true });
  db.persist(true);

  const postersDir = options.postersDir ? path.resolve(options.postersDir) : '';
  const uploadsDir = options.uploadsDir ? path.resolve(options.uploadsDir) : (postersDir ? path.dirname(postersDir) : '');

  const payload = buildEstra7ahExportPayload(db);
  const jsonBuf = Buffer.from(JSON.stringify(payload, null, 2), 'utf8');

  const secsImages = collectDirectoryImages(postersDir, 'SecsImag');
  const extsImages = [];
  const seenExts = new Set();

  if (uploadsDir) {
    const extDirs = [
      path.join(uploadsDir, 'exts'),
      path.join(uploadsDir, 'announcements'),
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
    { name: 'db/', isDir: true },
    { name: 'db/estra7ah.json', data: jsonBuf },
    { name: 'SecsImag/', isDir: true },
    ...secsImages.map((img) => ({ name: img.name, data: img.data })),
    { name: 'ExtsImage/', isDir: true },
    ...extsImages.map((img) => ({ name: img.name, data: img.data }))
  ];

  const zipBuffer = createZipBuffer(entries);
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

  fs.writeFileSync(fullPath, zipBuffer);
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
      secsImagesCount: secsImages.length,
      extsImagesCount: extsImages.length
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
    const raw = String(token || '').trim();
    if (!raw || /^https?:\/\//i.test(raw)) return '';
    const base = path.posix.basename(raw.replace(/\\/g, '/')).trim();
    if (!base) return '';
    const exact = copiedImageMap.get(base.toLowerCase());
    if (exact) return exact;
    const stem = base.replace(/\.[^.]+$/, '').toLowerCase();
    if (stem) {
      for (const [k, saved] of copiedImageMap.entries()) {
        if (k.replace(/\.[^.]+$/, '') === stem) {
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
    ? sanitizeImageBaseName(rawPoster)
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
  const arrCandidate = pickFirstValue(sec, ['scanPaths', 'scan_paths', 'paths', 'folders', 'dirs', 'directories']);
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
  'sections', 'section', 'secs', 'sec', 'mainsections', 'mainsecs', 'mainsec',
  'subsections', 'subsecs', 'subsec', 'sub_sections', 'sub_secs',
  'categories', 'category', 'cats', 'cat', 'departments', 'department',
  'folders', 'menus', 'menu', 'tabs', 'groups', 'catalogs',
  'seclist', 'sec_list', 'sectionslist', 'sections_list',
  'أقسام', 'الاقسام', 'الأقسام'
]);

const ITEM_COLLECTION_KEYS = new Set([
  'items', 'item', 'library_items', 'libraryitems', 'movies', 'movie',
  'series', 'videos', 'video', 'files', 'file', 'contents', 'content',
  'media', 'posts', 'links', 'articles', 'audio', 'downloads', 'books',
  'episodes', 'cards', 'programs', 'entries', 'records',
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
  'librarypaths', 'library_paths', 'paths', 'drives', 'scanpaths', 'scan_paths', 'roots', 'directories', 'dirs', 'المسارات'
]);

const SETTINGS_KEYS = new Set([
  'settings', 'app_settings', 'appsettings', 'config', 'configuration', 'options', 'site', 'info', 'general', 'preferences',
  'اعدادات', 'الإعدادات'
]);

const WRAPPER_OBJECT_KEYS = new Set([
  'data', 'db', 'database', 'estra7ah', 'straha', 'store', 'state', 'backup', 'payload', 'export', 'tables', 'root', 'app'
]);

function extractCollectionEntries(val) {
  if (Array.isArray(val)) {
    return val.filter((v) => v && typeof v === 'object');
  }
  if (val && typeof val === 'object') {
    // Handle LokiJS / wrapper object `{ data: [...] }` or `{ rows: [...] }` or `{ list: [...] }`
    const innerArr = pickFirstValue(val, ['data', 'rows', 'list', 'items', 'records']);
    if (Array.isArray(innerArr)) {
      return innerArr.filter((v) => v && typeof v === 'object');
    }
    const entries = [];
    for (const [idKey, item] of Object.entries(val)) {
      if (item && typeof item === 'object' && !Array.isArray(item)) {
        const existingId = pickFirstValue(item, ['id', '_id', 'secId', 'sec_id', 'extId', 'ext_id']);
        entries.push(existingId !== undefined ? item : { id: idKey, ...item });
      }
    }
    return entries;
  }
  return [];
}

function classifyHeuristicRecord(rec, imageHintSets = {}) {
  if (!rec || typeof rec !== 'object' || Array.isArray(rec)) return null;
  const keys = Object.keys(rec).map((k) => k.toLowerCase());
  const keySet = new Set(keys);

  // Skip obvious user/session/log/metadata objects
  if (keySet.has('password_hash') || keySet.has('token_hash') || keySet.has('session_token')) return null;

  const hasLabel = Boolean(pickFirstString(rec, [
    'name', 'title', 'secName', 'sec_name', 'secTitle', 'sec_title',
    'extName', 'ext_name', 'extTitle', 'ext_title', 'arabicName', 'arName',
    'displayName', 'label', 'text', 'caption', 'heading', 'الاسم', 'العنوان', 'اسم_القسم'
  ], ''));
  if (!hasLabel) return null;

  const streamUrl = pickFirstString(rec, ['stream_url', 'streamUrl', 'm3u8', 'rtmp', 'liveUrl'], '');
  if (streamUrl || /\.(m3u8|ts)(\?|$)/i.test(pickFirstString(rec, ['url', 'link', 'src'], ''))) {
    return 'live';
  }

  const posterRaw = pickFirstString(rec, [
    'poster_path', 'posterPath', 'poster', 'image', 'img',
    'secImage', 'sec_image', 'secImg', 'sec_img',
    'extImage', 'ext_image', 'extImg', 'ext_img',
    'photo', 'pic', 'cover', 'thumb', 'logo'
  ], '');
  const posterBase = posterRaw ? path.posix.basename(posterRaw.replace(/\\/g, '/')).toLowerCase() : '';

  if (
    keySet.has('extname') || keySet.has('ext_name') || keySet.has('extimage') || keySet.has('ext_image') ||
    keySet.has('exturl') || keySet.has('ext_url') ||
    (posterBase && imageHintSets.extsImages && imageHintSets.extsImages.has(posterBase))
  ) {
    return 'ext';
  }

  if (
    keySet.has('secname') || keySet.has('sec_name') || keySet.has('sectitle') || keySet.has('sec_title') ||
    keySet.has('secimage') || keySet.has('sec_image') || keySet.has('secpath') || keySet.has('sec_path') ||
    keySet.has('section_type') || keySet.has('sectiontype') || keySet.has('scan_paths_json') ||
    keySet.has('scanpaths') || keySet.has('subsections') || keySet.has('subsecs') ||
    keySet.has('children') || keySet.has('mainsec') || keySet.has('parent_id') || keySet.has('parentid') ||
    (posterBase && imageHintSets.secsImages && imageHintSets.secsImages.has(posterBase))
  ) {
    return 'section';
  }

  const hasFileOrUrl = Boolean(pickFirstString(rec, [
    'full_path', 'fullPath', 'filePath', 'file_path', 'diskPath', 'disk_path',
    'folderPath', 'folder_path', 'dirPath', 'dir_path', 'path', 'folder', 'dir',
    'external_url', 'externalUrl', 'url', 'link', 'href'
  ], ''));

  if (hasFileOrUrl) {
    const looksLikeDirectory = !/\.[a-z0-9]{2,5}$/i.test(pickFirstString(rec, ['path', 'folder', 'dir', 'diskPath', 'folderPath'], ''))
      && Boolean(pickFirstString(rec, ['folder', 'dir', 'diskPath', 'folderPath', 'dirPath'], ''));
    return looksLikeDirectory ? 'section' : 'item';
  }

  if (posterRaw) return 'section';
  return null;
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
    detectedTopKeys: parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? Object.keys(parsed).slice(0, 20)
      : []
  };

  if (!parsed || typeof parsed !== 'object') return out;

  if (Array.isArray(parsed)) {
    for (const rec of parsed) {
      const kind = classifyHeuristicRecord(rec, imageHintSets);
      if (kind === 'live') out.liveChannels.push(rec);
      else if (kind === 'ext') out.extensions.push(rec);
      else if (kind === 'item') out.items.push(rec);
      else if (rec && typeof rec === 'object') out.sections.push(rec);
    }
  } else if (Array.isArray(parsed._ndjsonDocs)) {
    for (const doc of parsed._ndjsonDocs) {
      const kindStr = pickFirstString(doc, ['type', 'collection', '_type', 'table', 'kind'], '').toLowerCase();
      if (kindStr.includes('sec') || kindStr.includes('cat') || getPropCI(doc, 'secName') || getPropCI(doc, 'scan_paths_json')) {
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
        else out.items.push(doc);
      }
    }
  } else {
    const visitedObjects = new WeakSet();

    const routeNamedCollection = (rawName, val, markAsSub = false) => {
      const keyLower = String(rawName || '').trim().toLowerCase();
      if (!keyLower || val === null || val === undefined) return false;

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
        return true;
      }

      if (SECTION_COLLECTION_KEYS.has(keyLower)) {
        const list = extractCollectionEntries(val);
        const isSubKey = markAsSub || keyLower.includes('sub');
        for (const entry of list) {
          out.sections.push(isSubKey ? { ...entry, __isSubSectionHint: true } : entry);
        }
        return true;
      }

      if (LIBRARY_PATH_KEYS.has(keyLower)) {
        const list = extractCollectionEntries(val);
        for (const entry of list) out.libraryPaths.push(entry);
        return true;
      }

      if (EXT_COLLECTION_KEYS.has(keyLower)) {
        const list = extractCollectionEntries(val);
        for (const entry of list) out.extensions.push(entry);
        return true;
      }

      if (ITEM_COLLECTION_KEYS.has(keyLower)) {
        const list = extractCollectionEntries(val);
        for (const entry of list) out.items.push(entry);
        return true;
      }

      if (LIVE_COLLECTION_KEYS.has(keyLower)) {
        const list = extractCollectionEntries(val);
        for (const entry of list) out.liveChannels.push(entry);
        return true;
      }

      if (NEWS_COLLECTION_KEYS.has(keyLower)) {
        const list = extractCollectionEntries(val);
        for (const entry of list) out.newsItems.push(entry);
        return true;
      }

      return false;
    };

    const inspectObject = (obj, depth = 0) => {
      if (!obj || typeof obj !== 'object' || Array.isArray(obj) || depth > 5) return;
      if (visitedObjects.has(obj)) return;
      visitedObjects.add(obj);

      const siteName = pickFirstString(obj, ['siteName', 'siteTitle', 'site_name', 'appName'], '');
      if (siteName && !out.settings.site_name) out.settings.site_name = siteName;

      // Support LokiJS `{ collections: [ { name: '...', data: [...] } ] }` and `{ tables: [ { name, rows } ] }`
      for (const containerKey of ['collections', 'tables']) {
        const arr = getPropCI(obj, containerKey);
        if (Array.isArray(arr)) {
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
        if (WRAPPER_OBJECT_KEYS.has(low) && v && typeof v === 'object' && !Array.isArray(v)) {
          inspectObject(v, depth + 1);
        }
      }
    };

    inspectObject(parsed, 0);

    // Heuristic deep discovery if named collections yielded 0 content records
    const foundAnyContent =
      out.sections.length > 0 ||
      out.items.length > 0 ||
      out.extensions.length > 0 ||
      out.liveChannels.length > 0 ||
      out.newsItems.length > 0;

    if (!foundAnyContent) {
      const seenHeuristic = new WeakSet();
      const discoverDeep = (node, depth = 0, parentKeyName = '') => {
        if (!node || typeof node !== 'object' || depth > 6) return;
        if (seenHeuristic.has(node)) return;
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
        const objEntries = vals.filter(([, v]) => v && typeof v === 'object' && !Array.isArray(v));
        if (objEntries.length > 0) {
          let classifiedInMap = 0;
          for (const [idKey, val] of objEntries) {
            const kind = classifyHeuristicRecord(val, imageHintSets);
            if (!kind) continue;
            classifiedInMap++;
            const withId = pickFirstValue(val, ['id', '_id']) !== undefined ? val : { id: idKey, ...val };
            if (kind === 'section') out.sections.push(withId);
            else if (kind === 'ext') out.extensions.push(withId);
            else if (kind === 'live') out.liveChannels.push(withId);
            else if (kind === 'item') out.items.push(withId);
          }
          if (classifiedInMap > 0) return;
        }

        for (const [k, v] of vals) {
          if (v && typeof v === 'object') {
            discoverDeep(v, depth + 1, k);
          }
        }
      };

      discoverDeep(parsed, 0, '');
    }
  }

  // Flatten nested subSections & nested section items (case-insensitive)
  const flatSections = [];
  const visitSection = (sec, inheritedParentKey = null) => {
    if (!sec || typeof sec !== 'object') return;
    const rawId = pickFirstValue(sec, ['id', '_id', 'secId', 'sec_id', 'subSecId', 'sub_sec_id', 'subId', 'sub_id', 'catId', 'cat_id', 'key', 'uid']);
    const secKey = rawId !== undefined ? String(rawId) : `auto_sec_${flatSections.length + 1}`;
    const clone = { ...sec, __secKey: secKey };
    const existingParent = pickFirstValue(clone, [
      '__parentKey', 'parent_id', 'parentId', 'parent', 'parentSec', 'parent_sec',
      'mainSec', 'main_sec', 'mainId', 'main_id', 'mainSectionId', 'subOf', 'sub_of', 'rootId'
    ]);
    if (inheritedParentKey && existingParent === undefined) {
      clone.__parentKey = inheritedParentKey;
    }
    flatSections.push(clone);

    const nestedItems = pickFirstValue(sec, ['items', 'contents', 'movies', 'videos', 'files', 'links', 'episodes', 'media']);
    if (Array.isArray(nestedItems)) {
      for (const item of nestedItems) {
        if (item && typeof item === 'object') {
          out.items.push({ ...item, __sectionKey: secKey });
        }
      }
    }

    const nestedExts = pickFirstValue(sec, ['exts', 'extensions', 'extras']);
    if (Array.isArray(nestedExts)) {
      for (const ext of nestedExts) {
        if (ext && typeof ext === 'object') {
          out.extensions.push({ ...ext, __sectionKey: secKey });
        }
      }
    }

    const nestedSubs = pickFirstValue(sec, ['subSections', 'subsections', 'sub_sections', 'subSecs', 'sub_secs', 'children', 'subs', 'subCategories']);
    if (Array.isArray(nestedSubs)) {
      for (const sub of nestedSubs) {
        visitSection(sub, secKey);
      }
    }
  };

  for (const sec of out.sections) {
    visitSection(sec, null);
  }
  out.sections = flatSections;

  return out;
}

function importEstra7ahJsonIntoDb(db, normalized, copiedImageMap) {
  const stats = {
    sectionsImported: 0,
    itemsImported: 0,
    extensionsImported: 0,
    liveChannelsImported: 0,
    newsItemsImported: 0,
    settingsUpdated: 0
  };

  const hasContentData =
    normalized.sections.length > 0 ||
    normalized.items.length > 0 ||
    normalized.extensions.length > 0;

  const hasAnyImportableData =
    hasContentData ||
    normalized.liveChannels.length > 0 ||
    normalized.newsItems.length > 0;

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
      upsertSetting.run(key, String(v));
      stats.settingsUpdated++;
    }

    // 2. Replace content tables cleanly
    const sectionIdMap = new Map();
    const pendingParentLinks = [];

    if (hasContentData) {
      db.prepare('DELETE FROM library_items').run();
      db.prepare('DELETE FROM library_paths').run();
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
        const sectionType = ['main', 'sub', 'movies', 'series', 'articles', 'audio', 'downloads', 'images', 'links', 'mixed'].includes(secTypeRaw)
          ? secTypeRaw
          : (sec.__isSubSectionHint ? 'sub' : 'main');
        const posterRaw = pickFirstString(sec, [
          'poster_path', 'posterPath', 'poster', 'image', 'img',
          'secImage', 'sec_image', 'secImg', 'sec_img',
          'subSecImage', 'sub_sec_image', 'subSecImg', 'sub_sec_img', 'subImage', 'sub_image', 'subImg', 'sub_img',
          'imageName', 'imgName', 'imagePath', 'imgPath',
          'photo', 'pic', 'picture', 'cover', 'thumb', 'thumbnail', 'iconPath', 'logo', 'bg'
        ], '');
        const rawSecId = pickFirstValue(sec, ['id', '_id', 'secId', 'sec_id', 'subSecId', 'sub_sec_id', 'subId', 'sub_id']);
        const posterPath = resolveMatchedPosterFileName(posterRaw, copiedImageMap, [
          rawSecId !== undefined ? String(rawSecId) : '',
          name
        ]);
        const gradient = pickFirstString(sec, ['gradient'], 'from-sky-700 via-slate-900 to-slate-950');
        const icon = pickFirstString(sec, ['icon', 'emoji'], 'folder');
        const scanPathsJson = normalizeScanPathsJson(sec);
        const autoScan = pickFirstBool(sec, ['auto_scan_enabled', 'autoScanEnabled', 'autoScan', 'auto_scan'], scanPathsJson !== '[]') ? 1 : 0;
        const contentModeRaw = pickFirstString(sec, ['content_mode', 'contentMode'], 'both').toLowerCase();
        const contentMode = ['auto', 'manual', 'both'].includes(contentModeRaw) ? contentModeRaw : 'both';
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
          getPropCI(sec, 'sec_id')
        ]
          .filter((v) => v !== undefined && v !== null && String(v).trim() !== '')
          .map((v) => String(v));
        for (const key of keysToMap) {
          sectionIdMap.set(key, newId);
        }
        sectionIdMap.set(`name:${name.toLowerCase()}`, newId);

        const parentRaw = pickFirstValue(sec, [
          '__parentKey', 'parent_id', 'parentId', 'parent', 'parentSec', 'parent_sec',
          'mainSec', 'main_sec', 'mainId', 'main_id', 'mainSectionId', 'subOf', 'sub_of', 'rootId'
        ]);
        if (parentRaw !== undefined && parentRaw !== null && String(parentRaw).trim() !== '' && String(parentRaw) !== '0') {
          pendingParentLinks.push({ childId: newId, parentKey: String(parentRaw) });
        }

        // Also register section scan paths in library_paths so disk browser & auto-scan stay in sync
        if (scanPathsJson !== '[]') {
          try {
            const parsedPaths = JSON.parse(scanPathsJson);
            if (Array.isArray(parsedPaths)) {
              for (const dp of parsedPaths) {
                if (typeof dp === 'string' && dp.trim()) {
                  normalized.libraryPaths.push({
                    label: name,
                    disk_path: dp.trim(),
                    section_id: String(sec.__secKey || newId),
                    __resolvedSectionId: newId
                  });
                }
              }
            }
          } catch (_e) { /* ignore */ }
        }

        // If a legacy section directly carries a URL/link, also add it as an accessible link item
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

      // Second pass: resolve parent_id hierarchy safely (preventing self-loops)
      const updateParent = db.prepare('UPDATE sections SET parent_id = ? WHERE id = ?');
      for (const link of pendingParentLinks) {
        const mappedParent = sectionIdMap.get(link.parentKey) || sectionIdMap.get(`name:${link.parentKey.toLowerCase()}`);
        if (mappedParent && mappedParent !== link.childId) {
          updateParent.run(mappedParent, link.childId);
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
          const secRef = lp.__resolvedSectionId || pickFirstValue(lp, ['section_id', 'sectionId', 'secId', 'sec_id']);
          const mappedSec = typeof secRef === 'number'
            ? secRef
            : (secRef != null ? (sectionIdMap.get(String(secRef)) || null) : null);
          const mediaType = pickFirstString(lp, ['media_type', 'mediaType'], 'mixed');
          const isEnabled = pickFirstBool(lp, ['is_enabled', 'isEnabled'], true) ? 1 : 0;
          const autoScan = pickFirstBool(lp, ['auto_scan', 'autoScan'], true) ? 1 : 0;
          insertLibPath.run(label, diskPath, mappedSec, mediaType, isEnabled, autoScan);
        }
      }

      let fallbackSectionId = stats.sectionsImported > 0
        ? Array.from(sectionIdMap.values())[0]
        : null;
      let extsSectionId = null;

      const ensureFallbackSection = (name = 'محتوى مستعاد', icon = 'folder') => {
        if (fallbackSectionId) return fallbackSectionId;
        const info = insertSection.run(
          null, name, 'تم استيراده من النسخة الاحتياطية', 'main', '',
          'from-sky-700 via-slate-900 to-slate-950', icon, '[]', 0, 'manual', 0, 0, 1, 0, 99, 0
        );
        fallbackSectionId = Number(info.lastInsertRowid);
        stats.sectionsImported++;
        return fallbackSectionId;
      };

      const ensureExtsSection = () => {
        if (extsSectionId) return extsSectionId;
        const existing = sectionIdMap.get('name:الإضافات والروابط') || sectionIdMap.get('name:إضافات');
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

      const insertItem = db.prepare(`
        INSERT INTO library_items (
          section_id, parent_item_id, source_type, item_type, title, custom_title, subtitle,
          description, article_body, full_path, external_url, relative_path, raw_name,
          custom_poster_path, gradient, icon, file_size, mime_type, extension,
          views, category, release_year, title_norm, search_text_norm,
          is_featured, featured_order, is_exclusive, is_hidden,
          stream_speed_kbps, download_speed_kbps
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      const itemIdMap = new Map();
      const pendingItemParents = [];

      const insertNormalizedItem = (item, idx, defaultSectionId, isExt = false) => {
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

        let secId = item.__resolvedSectionId || null;
        if (!secId) {
          const secRef = pickFirstValue(item, ['__sectionKey', 'section_id', 'sectionId', 'secId', 'sec_id', 'categoryId', 'catId', 'parentSec']);
          if (secRef !== undefined && secRef !== null && String(secRef).trim() !== '') {
            secId = sectionIdMap.get(String(secRef)) || sectionIdMap.get(`name:${String(secRef).trim().toLowerCase()}`) || null;
          }
        }
        if (!secId) secId = defaultSectionId;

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
          else if (/\.(mp4|mkv|webm|avi|mov)$/i.test(fullPath)) itemType = 'video';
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
        insertNormalizedItem(item, idx, ensureFallbackSection(), false);
      });

      normalized.extensions.forEach((ext, idx) => {
        insertNormalizedItem(ext, idx, ensureExtsSection(), true);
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
  });

  runImport();
  db.persist(true);
  if (typeof db.reloadFromDisk === 'function') {
    db.reloadFromDisk();
  }

  // Hard verification directly against live SQLite magazine.db AFTER persist + reload!
  const verifiedSections = safeCount(db, 'sections');
  const verifiedItems = safeCount(db, 'library_items');
  const verifiedLive = safeCount(db, 'live_channels');
  const verifiedNews = safeCount(db, 'news_items');

  if (hasContentData && verifiedSections <= 0) {
    throw new Error('فشل التحقق بعد الاستعادة: عدد الأقسام في قاعدة البيانات لا يزال 0 بعد قراءة db/estra7ah.json.');
  }
  if (verifiedSections + verifiedItems + verifiedLive + verifiedNews <= 0) {
    throw new Error('فشل التحقق بعد الاستعادة: لم يتم إدخال أي أقسام أو عناصر في قاعدة البيانات.');
  }

  return {
    ...stats,
    sectionsCount: verifiedSections,
    itemsCount: verifiedItems,
    liveChannelsCount: verifiedLive,
    newsItemsCount: verifiedNews
  };
}

/**
 * Safely validates and restores a ZIP backup archive:
 * - Hardened against Zip Slip / Path Traversal
 * - Validates db/estra7ah.json (and verifies mappable content > 0) OR embedded SQLite .db BEFORE mutating DB or creating safety snapshots
 * - Copies valid images from SecsImag/ and ExtsImage/ into postersDir (skipping corrupt/empty files like note.text)
 * - Creates/reuses automatic safety backup pre-restore-*.db BEFORE mutating DB
 * - Reloads magazine.db from disk and verifies COUNT > 0 before returning success
 */
function restoreZipBackupBuffer(db, backupsDir, buffer, sourceName = 'upload.zip', options = {}) {
  const entries = readZipEntries(buffer, { tolerant: true });
  if (entries.length === 0) {
    throw new Error('أرشيف ZIP فارغ ولا يحتوي على بيانات للاستعادة.');
  }

  // Locate db/estra7ah.json (preferred) or embedded SQLite database
  let jsonEntry = entries.find((e) => !e.isDir && /(^|\/)db\/estra7ah\.json$/i.test(e.name))
    || entries.find((e) => !e.isDir && /(^|\/)estra7ah\.json$/i.test(e.name));

  const sqliteEntry = entries.find((e) =>
    !e.isDir &&
    !e.corrupt &&
    /\.(db|sqlite|sqlite3)$/i.test(e.name) &&
    e.data.length >= 100 &&
    e.data.subarray(0, 16).equals(SQLITE_HEADER)
  );

  if (!jsonEntry && !sqliteEntry) {
    throw new Error('أرشيف ZIP غير صالح: لم يتم العثور على db/estra7ah.json أو قاعدة بيانات SQLite سليمة داخل الأرشيف.');
  }

  // Pre-collect valid media image names for heuristic classification & validation BEFORE any mutation
  const imageHintSets = { secsImages: new Set(), extsImages: new Set() };
  const validMediaEntries = [];
  let skippedFiles = 0;

  for (const entry of entries) {
    if (entry.isDir) continue;
    const lowerPath = entry.name.toLowerCase();
    const isMediaFolder = /(^|\/)(secsimag|extsimage|posters|uploads\/posters)\//i.test(lowerPath);
    if (!isMediaFolder) continue;

    if (entry.corrupt || entry.data.length === 0) {
      skippedFiles++;
      continue;
    }

    const safeFileName = sanitizeImageBaseName(entry.name);
    if (!safeFileName || !isValidImageBuffer(safeFileName, entry.data)) {
      skippedFiles++;
      continue;
    }

    if (/(^|\/)secsimag\//i.test(lowerPath)) imageHintSets.secsImages.add(safeFileName.toLowerCase());
    if (/(^|\/)extsimage\//i.test(lowerPath)) imageHintSets.extsImages.add(safeFileName.toLowerCase());
    validMediaEntries.push({ safeFileName, data: entry.data });
  }

  let normalizedJson = null;
  if (jsonEntry) {
    if (jsonEntry.corrupt || jsonEntry.data.length === 0) {
      if (!sqliteEntry) {
        throw new Error('ملف db/estra7ah.json داخل الأرشيف تالف أو فارغ.');
      }
      jsonEntry = null;
    } else {
      const parsedJson = parseEstra7ahJsonBuffer(jsonEntry.data);
      normalizedJson = normalizeIncomingPayload(parsedJson, imageHintSets);
      const totalMapped =
        normalizedJson.sections.length +
        normalizedJson.items.length +
        normalizedJson.extensions.length +
        normalizedJson.liveChannels.length +
        normalizedJson.newsItems.length;

      if (totalMapped <= 0) {
        if (sqliteEntry) {
          normalizedJson = null;
        } else {
          const keysHint = normalizedJson.detectedTopKeys.length > 0
            ? ` (المفاتيح المكتشفة في الملف: ${normalizedJson.detectedTopKeys.join(', ')})`
            : '';
          throw new Error(`ملف db/estra7ah.json لا يحتوي على أي أقسام أو عناصر قابلة للاستعادة${keysHint}.`);
        }
      }
    }
  }

  // If falling back to embedded SQLite .db, validate it completely BEFORE touching disk or creating safety backup
  if (!normalizedJson && sqliteEntry && typeof db.validateBuffer === 'function') {
    db.validateBuffer(sqliteEntry.data);
  }

  // Capture (or reuse) pre-restore safety snapshot ONLY AFTER validation succeeded!
  const safetySnapshot = createSafetyPreRestoreSnapshot(db, backupsDir);

  // Copy validated images into postersDir
  const postersDir = options.postersDir ? path.resolve(options.postersDir) : '';
  const copiedImageMap = new Map();
  let imagesRestored = 0;

  if (postersDir) {
    fs.mkdirSync(postersDir, { recursive: true });
    for (const img of validMediaEntries) {
      const destPath = path.resolve(postersDir, img.safeFileName);
      if (destPath.startsWith(postersDir + path.sep)) {
        try {
          fs.writeFileSync(destPath, img.data);
          copiedImageMap.set(img.safeFileName.toLowerCase(), img.safeFileName);
          imagesRestored++;
        } catch (_writeErr) {
          skippedFiles++;
        }
      } else {
        skippedFiles++;
      }
    }
  }

  // Apply DB restore (JSON import or SQLite binary swap)
  let restoreDetails = {};
  let finalSizeBytes = buffer.length;

  if (normalizedJson) {
    restoreDetails = importEstra7ahJsonIntoDb(db, normalizedJson, copiedImageMap);
    finalSizeBytes = db.exportBuffer().length;
  } else if (sqliteEntry) {
    const sqlRes = db.restoreFromBuffer(sqliteEntry.data);
    if (typeof db.reloadFromDisk === 'function') db.reloadFromDisk();
    finalSizeBytes = sqlRes.sizeBytes;
    restoreDetails = {
      restoredSqliteEntry: sqliteEntry.name,
      sectionsCount: safeCount(db, 'sections'),
      itemsCount: safeCount(db, 'library_items'),
      liveChannelsCount: safeCount(db, 'live_channels'),
      newsItemsCount: safeCount(db, 'news_items')
    };
  }

  const verifiedSections = Number(restoreDetails.sectionsCount || 0);
  const verifiedItems = Number(restoreDetails.itemsCount || 0);
  const summaryMessage = `تمت الاستعادة: ${verifiedSections} قسم، ${verifiedItems} عنصر، ${imagesRestored} صورة`;

  return {
    ok: true,
    format: 'zip',
    restoredFrom: sourceName,
    sizeBytes: finalSizeBytes,
    safetyBackupName: safetySnapshot.name,
    safetyBackupReused: Boolean(safetySnapshot.reused),
    imagesRestored,
    skippedFiles,
    sectionsCount: verifiedSections,
    itemsCount: verifiedItems,
    message: summaryMessage,
    ...restoreDetails
  };
}

function restoreBackupBuffer(db, backupsDir, buffer, sourceName = 'upload', options = {}) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || []);
  const looksZip = isZipBuffer(buf) || String(sourceName || '').toLowerCase().endsWith('.zip');
  if (looksZip) {
    return restoreZipBackupBuffer(db, backupsDir, buf, sourceName, options);
  }

  // Validate SQLite .db BEFORE creating any pre-restore safety snapshot so invalid files never spam backups/
  if (typeof db.validateBuffer === 'function') {
    db.validateBuffer(buf);
  }

  const safetySnapshot = createSafetyPreRestoreSnapshot(db, backupsDir);
  const result = db.restoreFromBuffer(buf);
  if (typeof db.reloadFromDisk === 'function') {
    db.reloadFromDisk();
  }

  const verifiedSections = safeCount(db, 'sections');
  const verifiedItems = safeCount(db, 'library_items');

  return {
    ok: true,
    format: 'db',
    restoredFrom: sourceName,
    sizeBytes: result.sizeBytes,
    safetyBackupName: safetySnapshot.name,
    safetyBackupReused: Boolean(safetySnapshot.reused),
    sectionsCount: verifiedSections,
    itemsCount: verifiedItems,
    imagesRestored: 0,
    message: `تمت الاستعادة: ${verifiedSections} قسم، ${verifiedItems} عنصر`
  };
}

function restoreBackupSnapshot(db, backupsDir, fileName, options = {}) {
  const fullPath = resolveSafeBackupPath(backupsDir, fileName);
  if (!fullPath || !fs.existsSync(fullPath)) {
    throw new Error('ملف النسخة الاحتياطية المطلوب غير موجود.');
  }
  const buffer = fs.readFileSync(fullPath);
  return restoreBackupBuffer(db, backupsDir, buffer, path.basename(fullPath), options);
}

module.exports = {
  resolveSafeBackupPath,
  classifyBackupFileName,
  listBackupSnapshots,
  createBackupSnapshot,
  createSafetyPreRestoreSnapshot,
  createZipBackupSnapshot,
  deleteBackupSnapshot,
  restoreZipBackupBuffer,
  restoreBackupBuffer,
  restoreBackupSnapshot
};
