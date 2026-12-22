'use strict';

const fs = require('fs');
const path = require('path');
const { isZipBuffer, createZipBuffer, readZipEntries } = require('../lib/zip-archive');

const SAFE_BACKUP_NAME_RE = /^[a-zA-Z0-9._-]{3,160}\.(db|zip)$/i;
const SQLITE_HEADER = Buffer.from('SQLite format 3\0', 'ascii');
const MAX_STORED_BACKUPS = 40;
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

function listBackupSnapshots(backupsDir) {
  const resolvedDir = path.resolve(backupsDir);
  fs.mkdirSync(resolvedDir, { recursive: true });
  const files = fs.readdirSync(resolvedDir).filter((name) => SAFE_BACKUP_NAME_RE.test(name));
  return files
    .map((name) => {
      const full = path.join(resolvedDir, name);
      const stat = fs.statSync(full);
      const format = name.toLowerCase().endsWith('.zip') ? 'zip' : 'db';
      return {
        name,
        format,
        sizeBytes: stat.size,
        createdAt: stat.mtime.toISOString(),
        isPreRestore: name.startsWith('pre-restore-')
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
    format: 'db',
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

function safeAll(db, sql, params = []) {
  try {
    return db.prepare(sql).all(...params);
  } catch (_e) {
    return [];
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
    version: '2.0.0',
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

  return {
    name: fileName,
    format: 'zip',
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

function pickFirstString(obj, keys, fallback = '') {
  if (!obj || typeof obj !== 'object') return fallback;
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === 'string' && v.trim()) return v.trim();
    if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  }
  return fallback;
}

function pickFirstNumber(obj, keys, fallback = 0) {
  if (!obj || typeof obj !== 'object') return fallback;
  for (const k of keys) {
    const v = obj[k];
    if (v === undefined || v === null || v === '') continue;
    const n = Number(v);
    if (Number.isFinite(n)) return Math.trunc(n);
  }
  return fallback;
}

function pickFirstBool(obj, keys, fallback = false) {
  if (!obj || typeof obj !== 'object') return fallback;
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === 'boolean') return v;
    if (typeof v === 'number') return v !== 0;
    if (typeof v === 'string') {
      const low = v.trim().toLowerCase();
      if (low === 'true' || low === '1' || low === 'yes') return true;
      if (low === 'false' || low === '0' || low === 'no') return false;
    }
  }
  return fallback;
}

function resolveMatchedPosterFileName(rawPoster, copiedImageMap) {
  const raw = String(rawPoster || '').trim();
  if (!raw) return '';
  if (/^https?:\/\//i.test(raw)) return '';
  const base = path.posix.basename(raw.replace(/\\/g, '/')).trim();
  if (!base) return '';
  const exact = copiedImageMap.get(base.toLowerCase());
  if (exact) return exact;
  // Also try matching without extension if legacy JSON stored stem only
  const stem = base.replace(/\.[^.]+$/, '').toLowerCase();
  for (const [k, saved] of copiedImageMap.entries()) {
    if (k.replace(/\.[^.]+$/, '') === stem) {
      return saved;
    }
  }
  return sanitizeImageBaseName(base);
}

function normalizeScanPathsJson(sec) {
  if (typeof sec.scan_paths_json === 'string' && sec.scan_paths_json.trim()) {
    try {
      const parsed = JSON.parse(sec.scan_paths_json);
      if (Array.isArray(parsed)) return JSON.stringify(parsed.map((p) => String(p || '').trim()).filter(Boolean));
    } catch (_e) { /* fallthrough */ }
  }
  const arrCandidate = sec.scanPaths || sec.paths || sec.folders || sec.dirs;
  if (Array.isArray(arrCandidate)) {
    return JSON.stringify(arrCandidate.map((p) => String(p || '').trim()).filter(Boolean));
  }
  const singlePath = pickFirstString(sec, ['diskPath', 'disk_path', 'folderPath', 'dirPath', 'folder', 'dir', 'path'], '');
  if (singlePath && !/^https?:\/\//i.test(singlePath)) {
    return JSON.stringify([singlePath]);
  }
  return '[]';
}

function normalizeIncomingPayload(parsed) {
  const out = {
    settings: {},
    sections: [],
    libraryPaths: [],
    items: [],
    liveChannels: [],
    newsItems: [],
    extensions: []
  };

  if (Array.isArray(parsed)) {
    // Plain array: treat as sections if entries look like sections/folders, else items
    const looksLikeSections = parsed.some((x) => x && (x.secName || x.section_type || x.scan_paths_json || x.subSections || x.items));
    if (looksLikeSections) out.sections = parsed;
    else out.items = parsed;
    return out;
  }

  if (Array.isArray(parsed._ndjsonDocs)) {
    for (const doc of parsed._ndjsonDocs) {
      const kind = String(doc.type || doc.collection || doc._type || '').toLowerCase();
      if (kind.includes('sec') || kind.includes('cat') || doc.secName || doc.scan_paths_json) {
        out.sections.push(doc);
      } else if (kind.includes('live') || doc.stream_url || doc.streamUrl) {
        out.liveChannels.push(doc);
      } else if (kind.includes('news') || kind.includes('announc')) {
        out.newsItems.push(doc);
      } else if (kind.includes('ext')) {
        out.extensions.push(doc);
      } else {
        out.items.push(doc);
      }
    }
    return out;
  }

  // Extract settings
  const rawSettings = parsed.settings || parsed.app_settings || parsed.config || parsed.site || parsed.info;
  if (rawSettings && typeof rawSettings === 'object' && !Array.isArray(rawSettings)) {
    out.settings = { ...rawSettings };
  } else if (Array.isArray(rawSettings)) {
    for (const row of rawSettings) {
      if (row && row.key) out.settings[String(row.key)] = row.value;
    }
  }
  if (typeof parsed.siteName === 'string' && parsed.siteName.trim()) out.settings.site_name = parsed.siteName.trim();
  if (typeof parsed.siteTitle === 'string' && parsed.siteTitle.trim()) out.settings.site_name = parsed.siteTitle.trim();

  // Extract sections (supporting Alkamel canonical + legacy archive JSON keys)
  const sectionKeys = ['sections', 'secs', 'Secs', 'mainSections', 'categories', 'departments', 'folders', 'menus'];
  for (const k of sectionKeys) {
    if (Array.isArray(parsed[k])) {
      out.sections.push(...parsed[k]);
    } else if (parsed[k] && typeof parsed[k] === 'object') {
      for (const [idKey, val] of Object.entries(parsed[k])) {
        if (val && typeof val === 'object') {
          out.sections.push({ id: val.id ?? val._id ?? idKey, ...val });
        }
      }
    }
  }

  // Extract library paths
  if (Array.isArray(parsed.libraryPaths)) out.libraryPaths.push(...parsed.libraryPaths);
  if (Array.isArray(parsed.library_paths)) out.libraryPaths.push(...parsed.library_paths);

  // Extract items / movies / links
  const itemKeys = ['items', 'library_items', 'libraryItems', 'movies', 'videos', 'files', 'contents', 'media', 'posts', 'links'];
  for (const k of itemKeys) {
    if (Array.isArray(parsed[k])) {
      out.items.push(...parsed[k]);
    }
  }

  // Extract extensions / extras (legacy archive Exts / extensions)
  const extKeys = ['exts', 'Exts', 'extensions', 'extras', 'apps', 'games'];
  for (const k of extKeys) {
    if (Array.isArray(parsed[k])) {
      out.extensions.push(...parsed[k]);
    } else if (parsed[k] && typeof parsed[k] === 'object') {
      for (const [idKey, val] of Object.entries(parsed[k])) {
        if (val && typeof val === 'object') {
          out.extensions.push({ id: val.id ?? val._id ?? idKey, ...val });
        }
      }
    }
  }

  // Extract live channels
  const liveKeys = ['liveChannels', 'live_channels', 'live', 'channels', 'streams', 'iptv'];
  for (const k of liveKeys) {
    if (Array.isArray(parsed[k])) out.liveChannels.push(...parsed[k]);
  }

  // Extract news / announcements
  const newsKeys = ['newsItems', 'news_items', 'news', 'announcements', 'ticker'];
  for (const k of newsKeys) {
    if (Array.isArray(parsed[k])) out.newsItems.push(...parsed[k]);
  }

  // Flatten nested subSections & nested section items
  const flatSections = [];
  const visitSection = (sec, inheritedParentKey = null) => {
    if (!sec || typeof sec !== 'object') return;
    const secKey = sec.id !== undefined && sec.id !== null
      ? String(sec.id)
      : (sec._id !== undefined && sec._id !== null ? String(sec._id) : `auto_sec_${flatSections.length + 1}`);
    const clone = { ...sec, __secKey: secKey };
    if (inheritedParentKey && clone.parent_id == null && clone.parentId == null && clone.parent == null) {
      clone.__parentKey = inheritedParentKey;
    }
    flatSections.push(clone);

    const nestedItems = sec.items || sec.contents || sec.movies || sec.files || sec.links;
    if (Array.isArray(nestedItems)) {
      for (const item of nestedItems) {
        if (item && typeof item === 'object') {
          out.items.push({ ...item, __sectionKey: secKey });
        }
      }
    }

    const nestedSubs = sec.subSections || sec.subsections || sec.children || sec.subs;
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

function importEstra7ahJsonIntoDb(db, parsed, copiedImageMap) {
  const normalized = normalizeIncomingPayload(parsed);

  const stats = {
    sectionsImported: 0,
    itemsImported: 0,
    extensionsImported: 0,
    liveChannelsImported: 0,
    newsItemsImported: 0,
    settingsUpdated: 0
  };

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

    // 2. Replace content tables cleanly ONLY when archive actually contains sections/items/extensions
    const hasContentData =
      normalized.sections.length > 0 ||
      normalized.items.length > 0 ||
      normalized.extensions.length > 0;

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
        const name = pickFirstString(sec, ['name', 'title', 'secName', 'sec_name', 'label'], `قسم ${idx + 1}`);
        const subtitle = pickFirstString(sec, ['subtitle', 'desc', 'description', 'note'], '');
        const secTypeRaw = pickFirstString(sec, ['section_type', 'sectionType', 'type'], 'main').toLowerCase();
        const sectionType = ['main', 'sub', 'movies', 'series', 'articles', 'audio', 'downloads', 'images', 'links', 'mixed'].includes(secTypeRaw)
          ? secTypeRaw
          : 'main';
        const posterRaw = pickFirstString(sec, ['poster_path', 'posterPath', 'poster', 'image', 'img', 'secImage', 'photo', 'pic', 'cover'], '');
        const posterPath = resolveMatchedPosterFileName(posterRaw, copiedImageMap);
        const gradient = pickFirstString(sec, ['gradient'], 'from-sky-700 via-slate-900 to-slate-950');
        const icon = pickFirstString(sec, ['icon'], 'folder');
        const scanPathsJson = normalizeScanPathsJson(sec);
        const autoScan = pickFirstBool(sec, ['auto_scan_enabled', 'autoScanEnabled', 'autoScan'], scanPathsJson !== '[]') ? 1 : 0;
        const contentModeRaw = pickFirstString(sec, ['content_mode', 'contentMode'], 'both').toLowerCase();
        const contentMode = ['auto', 'manual', 'both'].includes(contentModeRaw) ? contentModeRaw : 'both';
        const viewSpeed = Math.max(0, pickFirstNumber(sec, ['view_speed_kbps', 'viewSpeedKbps'], 0));
        const dlSpeed = Math.max(0, pickFirstNumber(sec, ['download_speed_kbps', 'downloadSpeedKbps'], 0));
        const allowDownloads = pickFirstBool(sec, ['allow_downloads', 'allowDownloads'], true) ? 1 : 0;

        let isHidden = pickFirstBool(sec, ['is_hidden', 'isHidden', 'hidden', 'hide'], false) ? 1 : 0;
        if (sec.active === false || sec.enabled === false || sec.visible === false) {
          isHidden = 1;
        }
        const sortOrder = pickFirstNumber(sec, ['sort_order', 'sortOrder', 'order', 'sort', 'position'], idx + 1);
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

        const keysToMap = [sec.__secKey, sec.id, sec._id, sec.secId, sec.sec_id]
          .filter((v) => v !== undefined && v !== null && String(v).trim() !== '')
          .map((v) => String(v));
        for (const key of keysToMap) {
          sectionIdMap.set(key, newId);
        }
        sectionIdMap.set(`name:${name.toLowerCase()}`, newId);

        const parentRaw = sec.__parentKey ?? sec.parent_id ?? sec.parentId ?? sec.parent ?? sec.mainSec ?? sec.subOf;
        if (parentRaw !== undefined && parentRaw !== null && String(parentRaw).trim() !== '' && String(parentRaw) !== '0') {
          pendingParentLinks.push({ childId: newId, parentKey: String(parentRaw) });
        }

        // If a legacy Estra7ah section directly carries a URL/link, also add it as an accessible link item inside the section
        const directUrl = pickFirstString(sec, ['url', 'link', 'href', 'external_url', 'externalUrl'], '');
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
        const mappedParent = sectionIdMap.get(link.parentKey);
        if (mappedParent && mappedParent !== link.childId) {
          updateParent.run(mappedParent, link.childId);
        }
      }

      // Restore library_paths if provided
      if (normalized.libraryPaths.length > 0) {
        const insertLibPath = db.prepare(`
          INSERT OR IGNORE INTO library_paths (label, disk_path, section_id, media_type, is_enabled, auto_scan)
          VALUES (?, ?, ?, ?, ?, ?)
        `);
        for (const lp of normalized.libraryPaths) {
          const diskPath = pickFirstString(lp, ['disk_path', 'diskPath', 'path'], '');
          if (!diskPath) continue;
          const label = pickFirstString(lp, ['label', 'name'], path.basename(diskPath) || diskPath);
          const mappedSec = lp.section_id != null ? (sectionIdMap.get(String(lp.section_id)) || null) : null;
          const mediaType = pickFirstString(lp, ['media_type', 'mediaType'], 'mixed');
          const isEnabled = pickFirstBool(lp, ['is_enabled', 'isEnabled'], true) ? 1 : 0;
          const autoScan = pickFirstBool(lp, ['auto_scan', 'autoScan'], true) ? 1 : 0;
          insertLibPath.run(label, diskPath, mappedSec, mediaType, isEnabled, autoScan);
        }
      }

      // Helper to get or create a fallback section if items/extensions arrive without an existing section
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
        const title = pickFirstString(item, ['title', 'name', 'extName', 'label', 'raw_name'], `عنصر ${idx + 1}`);
        const customTitle = pickFirstString(item, ['custom_title', 'customTitle'], '');
        const subtitle = pickFirstString(item, ['subtitle', 'shortDesc'], '');
        const description = pickFirstString(item, ['description', 'desc', 'summary', 'note'], '');
        const articleBody = pickFirstString(item, ['article_body', 'articleBody', 'body', 'content'], '');
        const fullPath = pickFirstString(item, ['full_path', 'fullPath', 'filePath', 'file_path', 'path'], '');
        const externalUrl = pickFirstString(item, ['external_url', 'externalUrl', 'url', 'link', 'href', 'target'], '');
        const relativePath = pickFirstString(item, ['relative_path', 'relativePath'], '');
        const rawName = pickFirstString(item, ['raw_name', 'rawName'], title);

        let secId = item.__resolvedSectionId || null;
        if (!secId) {
          const secRef = item.__sectionKey ?? item.section_id ?? item.sectionId ?? item.secId ?? item.sec_id ?? item.categoryId;
          if (secRef !== undefined && secRef !== null && String(secRef).trim() !== '') {
            secId = sectionIdMap.get(String(secRef)) || sectionIdMap.get(`name:${String(secRef).trim().toLowerCase()}`) || null;
          }
        }
        if (!secId) secId = defaultSectionId;

        const posterRaw = pickFirstString(item, ['custom_poster_path', 'customPosterPath', 'poster_path', 'poster', 'image', 'img', 'extImage', 'cover', 'thumb'], '');
        const customPosterPath = resolveMatchedPosterFileName(posterRaw, copiedImageMap);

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
        if (item.id != null) itemIdMap.set(String(item.id), newItemId);
        if (item._id != null) itemIdMap.set(String(item._id), newItemId);
        const pItem = item.parent_item_id ?? item.parentItemId;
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
        const posterRaw = pickFirstString(ch, ['poster_path', 'poster', 'image', 'logo'], '');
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
      normalized.newsItems.forEach((n, idx) => {
        const title = pickFirstString(n, ['title', 'text', 'message', 'headline'], '');
        if (!title) return;
        const body = pickFirstString(n, ['body', 'details', 'desc'], '');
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
  return stats;
}

/**
 * Safely validates and restores a ZIP backup archive:
 * - Hardened against Zip Slip / Path Traversal
 * - Accepts db/estra7ah.json (primary) OR embedded SQLite .db file
 * - Copies valid images from SecsImag/ and ExtsImage/ into postersDir (skipping corrupt/empty files like note.text)
 * - Creates automatic safety backup pre-restore-*.db BEFORE mutating DB or files
 */
function restoreZipBackupBuffer(db, backupsDir, buffer, sourceName = 'upload.zip', options = {}) {
  const entries = readZipEntries(buffer, { tolerant: true });
  if (entries.length === 0) {
    throw new Error('أرشيف ZIP فارغ ولا يحتوي على بيانات للاستعادة.');
  }

  // Locate db/estra7ah.json (preferred) or embedded SQLite database
  let jsonEntry = entries.find((e) => !e.isDir && e.name.toLowerCase() === 'db/estra7ah.json')
    || entries.find((e) => !e.isDir && /(^|\/)estra7ah\.json$/i.test(e.name));

  let sqliteEntry = entries.find((e) =>
    !e.isDir &&
    !e.corrupt &&
    /\.(db|sqlite|sqlite3)$/i.test(e.name) &&
    e.data.length >= 100 &&
    e.data.subarray(0, 16).equals(SQLITE_HEADER)
  );

  if (!jsonEntry && !sqliteEntry) {
    throw new Error('أرشيف ZIP غير صالح: لم يتم العثور على db/estra7ah.json أو قاعدة بيانات SQLite سليمة داخل الأرشيف.');
  }

  let parsedJson = null;
  if (jsonEntry) {
    if (jsonEntry.corrupt || jsonEntry.data.length === 0) {
      if (!sqliteEntry) {
        throw new Error('ملف db/estra7ah.json داخل الأرشيف تالف أو فارغ.');
      }
      jsonEntry = null;
    } else {
      parsedJson = parseEstra7ahJsonBuffer(jsonEntry.data);
    }
  }

  // Capture automatic pre-restore safety snapshot before any modification
  const safetySnapshot = createBackupSnapshot(db, backupsDir, 'pre-restore');

  // Copy valid images from SecsImag/, ExtsImage/, and posters/ into postersDir
  const postersDir = options.postersDir ? path.resolve(options.postersDir) : '';
  const copiedImageMap = new Map();
  let imagesRestored = 0;
  let skippedFiles = 0;

  if (postersDir) {
    fs.mkdirSync(postersDir, { recursive: true });
  }

  for (const entry of entries) {
    if (entry.isDir) continue;
    const lowerPath = entry.name.toLowerCase();
    const isMediaFolder = /(^|\/)(secsimag|extsimage|posters|uploads\/posters)\//i.test(lowerPath);

    if (!isMediaFolder) continue;

    // Safely skip empty, corrupt, or non-image helper files (e.g. note.text) without halting restore
    if (entry.corrupt || entry.data.length === 0) {
      skippedFiles++;
      continue;
    }

    const safeFileName = sanitizeImageBaseName(entry.name);
    if (!safeFileName || !isValidImageBuffer(safeFileName, entry.data)) {
      skippedFiles++;
      continue;
    }

    if (postersDir) {
      const destPath = path.resolve(postersDir, safeFileName);
      if (destPath.startsWith(postersDir + path.sep)) {
        try {
          fs.writeFileSync(destPath, entry.data);
          copiedImageMap.set(safeFileName.toLowerCase(), safeFileName);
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

  if (parsedJson) {
    restoreDetails = importEstra7ahJsonIntoDb(db, parsedJson, copiedImageMap);
    finalSizeBytes = db.exportBuffer().length;
  } else if (sqliteEntry) {
    const sqlRes = db.restoreFromBuffer(sqliteEntry.data);
    finalSizeBytes = sqlRes.sizeBytes;
    restoreDetails = { restoredSqliteEntry: sqliteEntry.name };
  }

  return {
    ok: true,
    format: 'zip',
    restoredFrom: sourceName,
    sizeBytes: finalSizeBytes,
    safetyBackupName: safetySnapshot.name,
    imagesRestored,
    skippedFiles,
    ...restoreDetails
  };
}

function restoreBackupBuffer(db, backupsDir, buffer, sourceName = 'upload', options = {}) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || []);
  const looksZip = isZipBuffer(buf) || String(sourceName || '').toLowerCase().endsWith('.zip');
  if (looksZip) {
    return restoreZipBackupBuffer(db, backupsDir, buf, sourceName, options);
  }

  // Direct SQLite .db restore (always captures automatic pre-restore safety snapshot first)
  const safetySnapshot = createBackupSnapshot(db, backupsDir, 'pre-restore');
  const result = db.restoreFromBuffer(buf);
  return {
    ok: true,
    format: 'db',
    restoredFrom: sourceName,
    sizeBytes: result.sizeBytes,
    safetyBackupName: safetySnapshot.name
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
  listBackupSnapshots,
  createBackupSnapshot,
  createZipBackupSnapshot,
  deleteBackupSnapshot,
  restoreZipBackupBuffer,
  restoreBackupBuffer,
  restoreBackupSnapshot
};
