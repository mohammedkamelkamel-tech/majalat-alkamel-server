'use strict';

const express = require('express');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const mime = require('mime-types');
const Database = require('better-sqlite3');

// ============================================================================
// Runtime & Bundled Paths (Supports Both `node server.js` and `pkg` Windows EXE)
// - APP_DIR: Read-only bundled snapshot (public/ UI assets) when running via pkg
// - RUNTIME_DIR: Writable directory next to Alkamel-Magazine.exe (data, posters, media, .env)
// ============================================================================
const IS_PKG = Boolean(process.pkg);
const APP_DIR = __dirname;
const RUNTIME_DIR = process.pkg ? path.dirname(process.execPath) : __dirname;

// ============================================================================
// Load Optional Local .env File (Zero External Dependency)
// ============================================================================
(function loadDotEnv() {
  const envPath = path.join(RUNTIME_DIR, '.env');
  if (!fs.existsSync(envPath)) return;
  try {
    const raw = fs.readFileSync(envPath, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eqIdx = trimmed.indexOf('=');
      if (eqIdx <= 0) continue;
      const key = trimmed.slice(0, eqIdx).trim();
      const val = trimmed.slice(eqIdx + 1).trim().replace(/^["']|["']$/g, '');
      if (key && !(key in process.env)) {
        process.env[key] = val;
      }
    }
  } catch {
    // Ignore malformed .env and rely on process.env defaults
  }
})();

// ============================================================================
// Configuration & Directory Setup
// ============================================================================
const PORT = Number.parseInt(process.env.PORT || '8080', 10) || 8080;
const HOST = '0.0.0.0';

const PUBLIC_DIR = path.join(APP_DIR, 'public');
const DATA_DIR = path.resolve(RUNTIME_DIR, 'data');
const MEDIA_DIR = path.resolve(RUNTIME_DIR, 'media');
const POSTERS_DIR = path.resolve(RUNTIME_DIR, 'posters');
const DB_PATH = path.join(DATA_DIR, 'majalat_alkamel.db');

const WRITABLE_DIRS = IS_PKG
  ? [DATA_DIR, MEDIA_DIR, POSTERS_DIR]
  : [PUBLIC_DIR, DATA_DIR, MEDIA_DIR, POSTERS_DIR];

for (const dir of WRITABLE_DIRS) {
  fs.mkdirSync(dir, { recursive: true });
}

const VALID_CATEGORIES = [
  'أفلام',
  'مسلسلات',
  'رياضة ومباريات',
  'برامج وألعاب',
  'صوتيات وإسلاميات',
  'مقالات وتقارير'
];

const VALID_MEDIA_TYPES = new Set(['video', 'audio', 'article', 'software', 'archive']);

// Explicit MIME mapping for common video, audio, installer, and archive formats
const EXPLICIT_MIME_TYPES = {
  '.mp4': 'video/mp4',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.m4v': 'video/x-m4v',
  '.ts': 'video/mp2t',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
  '.flac': 'audio/flac',
  '.opus': 'audio/opus',
  '.apk': 'application/vnd.android.package-archive',
  '.zip': 'application/zip',
  '.rar': 'application/vnd.rar',
  '.7z': 'application/x-7z-compressed',
  '.tar': 'application/x-tar',
  '.gz': 'application/gzip',
  '.iso': 'application/x-iso9660-image',
  '.exe': 'application/vnd.microsoft.portable-executable',
  '.msi': 'application/x-msi',
  '.dmg': 'application/x-apple-diskimage',
  '.pdf': 'application/pdf'
};

const VIDEO_EXTENSIONS = new Set(['.mp4', '.mkv', '.avi', '.mov', '.webm', '.m4v', '.ts']);
const AUDIO_EXTENSIONS = new Set(['.mp3', '.m4a', '.aac', '.ogg', '.wav', '.flac', '.opus']);
const ARCHIVE_EXTENSIONS = new Set(['.zip', '.rar', '.7z', '.tar', '.gz', '.iso']);
const SOFTWARE_EXTENSIONS = new Set(['.apk', '.exe', '.msi', '.dmg', '.pdf']);
const NON_VISUAL_EXTENSIONS = new Set([
  ...ARCHIVE_EXTENSIONS,
  ...SOFTWARE_EXTENSIONS,
  '.doc', '.docx', '.xls', '.xlsx'
]);
const SUPPORTED_SCAN_EXTENSIONS = new Set([
  ...VIDEO_EXTENSIONS,
  ...AUDIO_EXTENSIONS,
  ...ARCHIVE_EXTENSIONS,
  ...SOFTWARE_EXTENSIONS
]);

const ALLOWED_SCAN_INTERVALS = new Set([0, 5, 15, 30, 60, 180, 360]);
const MAX_SCAN_DEPTH = 6;
const MAX_SCAN_FILES_PER_RUN = 5000;

function resolveMimeType(filePath) {
  const ext = path.extname(filePath || '').toLowerCase();
  if (ext && EXPLICIT_MIME_TYPES[ext]) {
    return EXPLICIT_MIME_TYPES[ext];
  }
  return mime.lookup(filePath) || 'application/octet-stream';
}

function classifyMediaTypeByExtension(ext) {
  const normalized = (ext || '').toLowerCase();
  if (VIDEO_EXTENSIONS.has(normalized)) return 'video';
  if (AUDIO_EXTENSIONS.has(normalized)) return 'audio';
  if (ARCHIVE_EXTENSIONS.has(normalized)) return 'archive';
  return 'software';
}

const SESSION_COOKIE_NAME = 'majalat_admin_sid';
const REMEMBER_SESSION_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const SHORT_SESSION_MS = 12 * 60 * 60 * 1000; // 12 hours

// Optional allowlist of drive/directory roots for absolute disk paths
const ALLOWED_MEDIA_ROOTS = (process.env.ALLOWED_MEDIA_ROOTS || '')
  .split(',')
  .map((entry) => entry.trim())
  .filter(Boolean)
  .map((entry) => path.resolve(entry));

// ============================================================================
// SQLite Database Initialization (better-sqlite3 with pkg Native Addon Support)
// ============================================================================
function resolveBetterSqlite3NativeBinding() {
  // 1. Prefer native addon placed directly alongside Alkamel-Magazine.exe
  const externalCandidates = [
    path.join(RUNTIME_DIR, 'better_sqlite3.node'),
    path.join(RUNTIME_DIR, 'native', 'better_sqlite3.node')
  ];
  for (const candidate of externalCandidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  // 2. When packaged with pkg, extract bundled better_sqlite3.node into writable DATA_DIR if needed
  if (IS_PKG) {
    const snapshotBinding = path.join(
      APP_DIR,
      'node_modules',
      'better-sqlite3',
      'build',
      'Release',
      'better_sqlite3.node'
    );
    if (fs.existsSync(snapshotBinding)) {
      const extractedTarget = path.join(DATA_DIR, 'better_sqlite3.node');
      try {
        const snapshotStat = fs.statSync(snapshotBinding);
        let shouldExtract = !fs.existsSync(extractedTarget);
        if (!shouldExtract) {
          const existingStat = fs.statSync(extractedTarget);
          shouldExtract = existingStat.size !== snapshotStat.size;
        }
        if (shouldExtract) {
          fs.copyFileSync(snapshotBinding, extractedTarget);
        }
        return extractedTarget;
      } catch (err) {
        console.error('[SQLite] تعذر استخراج مكتبة قاعدة البيانات:', err.message);
      }
    }
  }

  return undefined;
}

const nativeBindingPath = resolveBetterSqlite3NativeBinding();
const db = nativeBindingPath
  ? new Database(DB_PATH, { nativeBinding: nativeBindingPath })
  : new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
db.pragma('synchronous = NORMAL');

db.exec(`
  CREATE TABLE IF NOT EXISTS media_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    category TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    poster_path TEXT DEFAULT NULL,
    media_path TEXT DEFAULT NULL,
    media_type TEXT NOT NULL DEFAULT 'video',
    duration TEXT DEFAULT '',
    release_year INTEGER DEFAULT 2026,
    views INTEGER NOT NULL DEFAULT 0,
    featured INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS admin_config (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS admin_sessions (
    token_hash TEXT PRIMARY KEY,
    expires_at INTEGER NOT NULL,
    remember INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS scan_folders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    folder_path TEXT NOT NULL UNIQUE,
    category TEXT NOT NULL DEFAULT 'auto',
    recursive INTEGER NOT NULL DEFAULT 1,
    enabled INTEGER NOT NULL DEFAULT 1,
    last_scanned_at TEXT DEFAULT NULL,
    last_added_count INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE INDEX IF NOT EXISTS idx_media_items_category ON media_items(category);
  CREATE INDEX IF NOT EXISTS idx_media_items_created_at ON media_items(created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_media_items_views ON media_items(views DESC);
  CREATE INDEX IF NOT EXISTS idx_media_items_media_path ON media_items(media_path);
  CREATE INDEX IF NOT EXISTS idx_admin_sessions_expires ON admin_sessions(expires_at);
`);

// Seed realistic initial Arabic content if database is empty
const countRow = db.prepare('SELECT COUNT(*) AS count FROM media_items').get();
if (countRow.count === 0) {
  const insertSeed = db.prepare(`
    INSERT INTO media_items (
      title, category, description, poster_path, media_path, media_type, duration, release_year, views, featured
    ) VALUES (
      @title, @category, @description, @poster_path, @media_path, @media_type, @duration, @release_year, @views, @featured
    )
  `);

  const seedItems = [
    {
      title: 'فانوس القلعة: حكاية من ليالي الشرق',
      category: 'أفلام',
      description: 'فيلم درامي تاريخي يروي قصة رحّالة يكتشف مخطوطة نادرة تقوده عبر أزقة مدينة قديمة مليئة بالأسرار والتحديات الإنسانية.',
      poster_path: null,
      media_path: null,
      media_type: 'video',
      duration: '01:54:00',
      release_year: 2025,
      views: 1284,
      featured: 1
    },
    {
      title: 'أفق الصحراء — الموسم الأول',
      category: 'مسلسلات',
      description: 'مسلسل تشويق عربي متكامل الحلقات يتتبع مسيرة مهندسين في قلب الصحراء الكبرى لبناء أكبر محطة طاقة شمسية محلية.',
      poster_path: null,
      media_path: null,
      media_type: 'video',
      duration: '12 حلقة',
      release_year: 2026,
      views: 2450,
      featured: 1
    },
    {
      title: 'ملخص قمة النهائي القاري — تحليل تكتيكي شامل',
      category: 'رياضة ومباريات',
      description: 'تغطية مرئية كاملة لأبرز لحظات المباراة النهائية مع قراءة فنية للخطط الهجومية والتحولات الدفاعية بدقة عالية.',
      poster_path: null,
      media_path: null,
      media_type: 'video',
      duration: '42:15',
      release_year: 2026,
      views: 3190,
      featured: 1
    },
    {
      title: 'حزمة أدوات صيانة Windows الاحترافية 2026',
      category: 'برامج وألعاب',
      description: 'مجموعة مختارة من البرامج الخفيفة والآمنة لتحسين أداء نظام التشغيل وإدارة الشبكة المحلية وتسريع الإقلاع بصيغة مضغوطة جاهزة للتحميل المباشر.',
      poster_path: null,
      media_path: null,
      media_type: 'software',
      duration: '480 MB',
      release_year: 2026,
      views: 876,
      featured: 0
    },
    {
      title: 'تلاوة خاشعة من سورة الكهف — تسجيل استوديو نقي',
      category: 'صوتيات وإسلاميات',
      description: 'تسجيل صوتي فائق النقاء لتلاوة مباركة من سورة الكهف بجودة عالية مناسبة للاستماع عبر جميع أجهزة المنزل.',
      poster_path: null,
      media_path: null,
      media_type: 'audio',
      duration: '28:40',
      release_year: 2025,
      views: 4120,
      featured: 1
    },
    {
      title: 'كيف تبني مكتبة وسائط منزلية سريعة على شبكتك المحلية؟',
      category: 'مقالات وتقارير',
      description: 'تقرير تقني مفصّل يشرح آلية عمل البث المحلي عبر HTTP Range Requests وكيفية تنظيم الأفلام والملفات الصوتية لتعمل بسلاسة على الهواتف والشاشات الذكية دون استهلاك الإنترنت.',
      poster_path: null,
      media_path: null,
      media_type: 'article',
      duration: '6 دقائق قراءة',
      release_year: 2026,
      views: 654,
      featured: 0
    },
    {
      title: 'رحلة إلى جبال الأطلس — وثائقي الطبيعة',
      category: 'أفلام',
      description: 'وثائقي بصري مذهل يرصد الحياة البرية والقرى الجبلية العريقة بين قمم جبال الأطلس المغطاة بالثلوج.',
      poster_path: null,
      media_path: null,
      media_type: 'video',
      duration: '58:20',
      release_year: 2025,
      views: 940,
      featured: 0
    },
    {
      title: 'سلسلة السيرة النبوية — دروس وعبر معاصرة',
      category: 'صوتيات وإسلاميات',
      description: 'حلقات صوتية مركّزة تستعرض أبرز المواقف التربوية والقيادية في السيرة النبوية بأسلوب ميسّر وواضح.',
      poster_path: null,
      media_path: null,
      media_type: 'audio',
      duration: '15 حلقة',
      release_year: 2025,
      views: 1835,
      featured: 0
    },
    {
      title: 'موسوعة تطبيقات أندرويد الأساسية بدون إنترنت (APK Pack)',
      category: 'برامج وألعاب',
      description: 'حزمة مضغوطة تضم أهم مشغلات الوسائط (VLC و MX Player) وتطبيقات إدارة الملفات لتثبيتها مباشرة عبر الشبكة المحلية.',
      poster_path: null,
      media_path: null,
      media_type: 'archive',
      duration: '215 MB',
      release_year: 2026,
      views: 1520,
      featured: 1
    }
  ];

  const seedTransaction = db.transaction((items) => {
    for (const item of items) {
      insertSeed.run(item);
    }
  });
  seedTransaction(seedItems);
}

// ============================================================================
// Admin Authentication, Scrypt Password Hashing & Session Store
// ============================================================================
function hashPasswordScrypt(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `scrypt:${salt}:${derived}`;
}

function verifyPasswordScrypt(password, storedHash) {
  if (!storedHash || !storedHash.startsWith('scrypt:')) return false;
  const parts = storedHash.split(':');
  if (parts.length !== 3) return false;
  const [, salt, expectedHex] = parts;
  const actualBuf = crypto.scryptSync(password, salt, 64);
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  if (actualBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

function timingSafeCompareStrings(a, b) {
  const hashA = crypto.createHash('sha256').update(String(a)).digest();
  const hashB = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

function getEnvAdminPassword() {
  const envVal = (process.env.ADMIN_PASSWORD || '').trim();
  return envVal.length > 0 ? envVal : null;
}

function getStoredAdminPasswordHash() {
  const row = db.prepare("SELECT value FROM admin_config WHERE key = 'admin_password_hash'").get();
  return row ? row.value : null;
}

function isAdminSetupRequired() {
  return !getEnvAdminPassword() && !getStoredAdminPasswordHash();
}

function verifyAdminPassword(candidatePassword) {
  if (typeof candidatePassword !== 'string' || candidatePassword.length === 0) return false;
  const envPassword = getEnvAdminPassword();
  if (envPassword) {
    return timingSafeCompareStrings(candidatePassword, envPassword);
  }
  const storedHash = getStoredAdminPasswordHash();
  if (!storedHash) return false;
  return verifyPasswordScrypt(candidatePassword, storedHash);
}

function hashSessionToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function parseCookies(req) {
  const header = req.headers.cookie;
  const cookies = {};
  if (!header) return cookies;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    try {
      cookies[key] = decodeURIComponent(val);
    } catch {
      cookies[key] = val;
    }
  }
  return cookies;
}

function createAdminSession(remember) {
  const now = Date.now();
  db.prepare('DELETE FROM admin_sessions WHERE expires_at <= ?').run(now);
  const rawToken = crypto.randomBytes(32).toString('hex');
  const tokenHash = hashSessionToken(rawToken);
  const ttlMs = remember ? REMEMBER_SESSION_MS : SHORT_SESSION_MS;
  const expiresAt = now + ttlMs;
  db.prepare(
    'INSERT INTO admin_sessions (token_hash, expires_at, remember, created_at) VALUES (?, ?, ?, ?)'
  ).run(tokenHash, expiresAt, remember ? 1 : 0, now);
  return { rawToken, expiresAt, ttlMs };
}

function setSessionCookie(req, res, rawToken, remember, ttlMs) {
  const isHttps = req.secure || req.headers['x-forwarded-proto'] === 'https';
  const attrs = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(rawToken)}`,
    'Path=/',
    'HttpOnly',
    isHttps ? 'SameSite=None' : 'SameSite=Lax'
  ];
  if (isHttps) {
    attrs.push('Secure', 'Partitioned');
  }
  if (remember) {
    attrs.push(`Max-Age=${Math.floor(ttlMs / 1000)}`);
  }
  res.setHeader('Set-Cookie', attrs.join('; '));
}

function clearSessionCookie(req, res) {
  const isHttps = req.secure || req.headers['x-forwarded-proto'] === 'https';
  const attrs = [
    `${SESSION_COOKIE_NAME}=`,
    'Path=/',
    'HttpOnly',
    'Max-Age=0',
    isHttps ? 'SameSite=None' : 'SameSite=Lax'
  ];
  if (isHttps) {
    attrs.push('Secure', 'Partitioned');
  }
  res.setHeader('Set-Cookie', attrs.join('; '));
}

function getActiveSessionFromRequest(req) {
  let token = null;
  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    token = authHeader.slice(7).trim();
  }
  if (!token) {
    const cookies = parseCookies(req);
    token = cookies[SESSION_COOKIE_NAME] || null;
  }
  if (!token || token.length < 32) return null;

  const tokenHash = hashSessionToken(token);
  const session = db
    .prepare('SELECT token_hash, expires_at, remember FROM admin_sessions WHERE token_hash = ?')
    .get(tokenHash);
  if (!session) return null;

  if (session.expires_at <= Date.now()) {
    db.prepare('DELETE FROM admin_sessions WHERE token_hash = ?').run(tokenHash);
    return null;
  }
  return session;
}

function verifyMutationCsrf(req) {
  // For state-changing cookie-authenticated requests, require matching Origin or custom X-Requested-With header
  if (req.headers['x-requested-with'] === 'MajalatAlKamelAdmin') {
    return true;
  }
  const origin = req.headers.origin;
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  if (origin && host) {
    try {
      const parsedOrigin = new URL(origin);
      return parsedOrigin.host === host;
    } catch {
      return false;
    }
  }
  return false;
}

function requireAdminAuth(req, res, next) {
  const session = getActiveSessionFromRequest(req);
  if (!session) {
    return res.status(401).json({ error: 'يرجى تسجيل الدخول بصلاحية المدير أولاً' });
  }
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) && !verifyMutationCsrf(req)) {
    return res.status(403).json({ error: 'طلب غير مصرح به (تحقق من مصدر الطلب)' });
  }
  req.adminSession = session;
  return next();
}

// ============================================================================
// Security, Windows Direct Disk Path Validation & Formatting Helpers
// ============================================================================
function resolveConfinedPath(baseDir, relativeInput) {
  if (!relativeInput || typeof relativeInput !== 'string') {
    return null;
  }
  const trimmed = relativeInput.trim().replace(/\\/g, '/').replace(/^\/+/, '');
  if (!trimmed || trimmed.includes('\0')) {
    return null;
  }
  const resolved = path.resolve(baseDir, trimmed);
  const normalizedBase = baseDir.endsWith(path.sep) ? baseDir : baseDir + path.sep;
  if (!resolved.startsWith(normalizedBase)) {
    return null;
  }
  return resolved;
}

function isWindowsDriveAbsolutePath(input) {
  return /^[a-zA-Z]:[\\/]/.test(input);
}

function isBlockedSystemPath(resolvedPath) {
  const normalized = resolvedPath.replace(/\\/g, '/').toLowerCase();
  const blockedPrefixes = [
    'c:/windows/',
    'c:/program files/',
    'c:/program files (x86)/',
    'c:/programdata/',
    '/etc/',
    '/proc/',
    '/sys/',
    '/dev/'
  ];
  return blockedPrefixes.some((prefix) => normalized === prefix.slice(0, -1) || normalized.startsWith(prefix));
}

function isInsideAllowedRoots(resolvedPath) {
  if (ALLOWED_MEDIA_ROOTS.length === 0) return true;
  const isWin = process.platform === 'win32';
  const target = isWin ? resolvedPath.toLowerCase() : resolvedPath;
  return ALLOWED_MEDIA_ROOTS.some((root) => {
    const base = isWin ? root.toLowerCase() : root;
    const cleanBase = base.endsWith(path.sep) ? base.slice(0, -1) : base;
    const withSep = cleanBase + path.sep;
    return target === cleanBase || target.startsWith(withSep);
  });
}

function isUncNetworkPath(input) {
  return typeof input === 'string' && (/^\\\\/.test(input) || /^\/\//.test(input));
}

// Resolves either a relative filename inside MEDIA_DIR OR a direct Windows/local absolute disk path (e.g., D:\Magazine\...)
function resolveMediaDiskPath(rawInput) {
  if (!rawInput || typeof rawInput !== 'string') {
    return { ok: false, error: 'المسار فارغ' };
  }
  const trimmed = rawInput.trim().replace(/^["']|["']$/g, '');
  if (!trimmed || trimmed.includes('\0')) {
    return { ok: false, error: 'مسار غير صالح' };
  }
  if (isUncNetworkPath(trimmed)) {
    return { ok: false, error: 'لا يُسمح بربط مسارات الشبكة UNC؛ يرجى استخدام مسار قرص محلي' };
  }

  let resolved;
  const isAbsolute = path.isAbsolute(trimmed) || isWindowsDriveAbsolutePath(trimmed);

  if (isAbsolute) {
    resolved = path.resolve(trimmed);
    if (isBlockedSystemPath(resolved)) {
      return { ok: false, error: 'لا يُسمح بربط ملفات من مجلدات النظام المحمية' };
    }
    if (!isInsideAllowedRoots(resolved)) {
      return { ok: false, error: 'المسار خارج المجلدات المسموح بها في إعدادات الخادم (ALLOWED_MEDIA_ROOTS)' };
    }
  } else {
    const confined = resolveConfinedPath(MEDIA_DIR, trimmed);
    if (!confined) {
      return { ok: false, error: 'مسار نسبي غير صالح' };
    }
    resolved = confined;
  }

  return { ok: true, resolvedPath: resolved, storedPath: isAbsolute ? resolved : trimmed.replace(/\\/g, '/') };
}

function inspectMediaFileOnDisk(rawInput) {
  const resolution = resolveMediaDiskPath(rawInput);
  if (!resolution.ok) {
    return { exists: false, error: resolution.error };
  }
  try {
    const stat = fs.statSync(resolution.resolvedPath);
    if (!stat.isFile()) {
      return { exists: false, error: 'المسار يشير إلى مجلد وليس إلى ملف' };
    }
    const ext = path.extname(resolution.resolvedPath).toLowerCase();
    const suggestedMediaType = classifyMediaTypeByExtension(ext);

    return {
      exists: true,
      resolvedPath: resolution.resolvedPath,
      storedPath: resolution.storedPath,
      fileName: path.basename(resolution.resolvedPath),
      fileSize: stat.size,
      fileSizeFormatted: formatFileSize(stat.size),
      mimeType: resolveMimeType(resolution.resolvedPath),
      suggestedMediaType
    };
  } catch {
    return {
      exists: false,
      error: 'الملف غير موجود على القرص في المسار المحدد. تأكد من صحة المسار واسم الملف والامتداد.'
    };
  }
}

// ============================================================================
// Auto-Scan Directory Validation, Clean Title Generation & Periodic Scheduler
// ============================================================================
function isDriveOrFilesystemRoot(resolvedPath) {
  const normalized = resolvedPath.replace(/\\/g, '/').replace(/\/+$/, '');
  return normalized === '' || normalized === '/' || /^[a-zA-Z]:$/.test(normalized);
}

function resolveMediaDirectoryPath(rawInput) {
  if (!rawInput || typeof rawInput !== 'string') {
    return { ok: false, error: 'يرجى إدخال مسار المجلد' };
  }
  const trimmed = rawInput.trim().replace(/^["']|["']$/g, '');
  if (!trimmed || trimmed.includes('\0')) {
    return { ok: false, error: 'مسار المجلد غير صالح' };
  }
  if (isUncNetworkPath(trimmed)) {
    return { ok: false, error: 'لا يُسمح بفحص مسارات الشبكة UNC؛ يرجى اختيار مجلد محلي على أقراص السيرفر' };
  }

  let resolved;
  const isAbsolute = path.isAbsolute(trimmed) || isWindowsDriveAbsolutePath(trimmed);
  if (isAbsolute) {
    resolved = path.resolve(trimmed);
    if (isDriveOrFilesystemRoot(resolved)) {
      return { ok: false, error: 'لا يُسمح بفحص جذر القرص بالكامل؛ يرجى تحديد مجلد فرعي مثل D:\\Magazine\\Movies' };
    }
    if (isBlockedSystemPath(resolved)) {
      return { ok: false, error: 'لا يُسمح بفحص مجلدات النظام المحمية' };
    }
    if (!isInsideAllowedRoots(resolved)) {
      return { ok: false, error: 'المجلد خارج المسارات المسموح بها في إعدادات الخادم (ALLOWED_MEDIA_ROOTS)' };
    }
  } else {
    const confined = resolveConfinedPath(MEDIA_DIR, trimmed);
    if (!confined) {
      return { ok: false, error: 'مسار المجلد النسبي غير صالح' };
    }
    resolved = confined;
  }

  try {
    const stat = fs.statSync(resolved);
    if (!stat.isDirectory()) {
      return { ok: false, error: 'المسار المحدد لا يشير إلى مجلد موجود على القرص' };
    }
  } catch {
    return { ok: false, error: 'المجلد غير موجود على القرص. تأكد من كتابة المسار الصحيح.' };
  }

  return { ok: true, resolvedPath: resolved };
}

function normalizePathForDedupe(rawPath) {
  if (!rawPath || typeof rawPath !== 'string') return '';
  const trimmed = rawPath.trim();
  const isAbs = path.isAbsolute(trimmed) || isWindowsDriveAbsolutePath(trimmed);
  const canonical = isAbs ? path.resolve(trimmed) : path.resolve(MEDIA_DIR, trimmed);
  const unified = canonical.replace(/\\/g, '/');
  return process.platform === 'win32' || isWindowsDriveAbsolutePath(trimmed)
    ? unified.toLowerCase()
    : unified;
}

function extractYearFromFilename(fileName) {
  const match = fileName.match(/(?:^|[\s._\-([\[])((?:19|20)\d{2})(?:$|[\s._\-)\]])/);
  if (!match) return new Date().getFullYear();
  const year = Number.parseInt(match[1], 10);
  const currentYear = new Date().getFullYear();
  return year >= 1950 && year <= currentYear + 1 ? year : currentYear;
}

function cleanTitleFromFilename(fileName) {
  const ext = path.extname(fileName || '');
  let base = path.basename(fileName || '', ext);

  // Remove common bracketed tags such as [1080p], (WEB-DL), {HEVC}
  base = base.replace(/[\[\({][^\]\)}]{1,40}[\]\)}]/g, ' ');
  // Replace separators with spaces
  base = base.replace(/[._+]+/g, ' ').replace(/\s*-\s*/g, ' - ');
  // Remove common media release / codec / quality tokens
  base = base.replace(
    /\b(?:2160p|1080p|720p|480p|360p|4k|uhd|hdr10|hdr|bluray|blu-ray|bdrip|brrip|web-dl|webdl|webrip|hdrip|dvdrip|hdtv|camrip|x264|x265|h264|h265|hevc|av1|aac|ac3|dts|ddp5\.?1|10bit|8bit|proper|repack|extended|unrated|subbed|dubbed|yify|rarbg|xvid|divx)\b/gi,
    ' '
  );
  // Collapse redundant spaces and trailing separators
  base = base.replace(/\s*-\s*$/g, '').replace(/^\s*-\s*/g, '').replace(/\s{2,}/g, ' ').trim();

  if (base.length < 2) {
    base = path.basename(fileName || 'مادة جديدة', ext).replace(/[._]+/g, ' ').trim();
  }
  return base.slice(0, 170) || 'مادة وسائط جديدة';
}

function inferCategoryFromFolderPath(fullFilePath, configuredCategory, ext) {
  if (configuredCategory && VALID_CATEGORIES.includes(configuredCategory)) {
    return configuredCategory;
  }

  // Automatic classification by folder / parent directory name (Arabic & English keywords)
  const dirText = path.dirname(fullFilePath).replace(/\\/g, '/').toLowerCase();
  const folderRules = [
    { category: 'أفلام', keywords: ['أفلام', 'افلام', 'movies', 'movie', 'films', 'film', 'cinema'] },
    { category: 'مسلسلات', keywords: ['مسلسلات', 'مسلسل', 'حلقات', 'series', 'tv', 'shows', 'episodes', 'anime', 'انمي'] },
    { category: 'رياضة ومباريات', keywords: ['رياضة', 'رياضه', 'مباريات', 'مباراة', 'كرة', 'sports', 'sport', 'matches', 'football', 'highlights'] },
    { category: 'برامج وألعاب', keywords: ['برامج', 'ألعاب', 'العاب', 'تطبيقات', 'software', 'apps', 'games', 'apk', 'tools', 'windows', 'iso', 'setup'] },
    { category: 'صوتيات وإسلاميات', keywords: ['صوتيات', 'إسلاميات', 'اسلاميات', 'قرآن', 'قران', 'أناشيد', 'اناشيد', 'دروس', 'audio', 'islamic', 'quran', 'mp3', 'podcast'] },
    { category: 'مقالات وتقارير', keywords: ['مقالات', 'تقارير', 'كتب', 'articles', 'docs', 'books', 'pdf'] }
  ];

  for (const rule of folderRules) {
    if (rule.keywords.some((kw) => dirText.includes(kw))) {
      return rule.category;
    }
  }

  // Fallback classification by file extension
  if (AUDIO_EXTENSIONS.has(ext)) return 'صوتيات وإسلاميات';
  if (ARCHIVE_EXTENSIONS.has(ext) || SOFTWARE_EXTENSIONS.has(ext)) return 'برامج وألعاب';
  return 'أفلام';
}

const SKIPPED_SCAN_DIR_NAMES = new Set([
  '$recycle.bin',
  'system volume information',
  'node_modules',
  '.git',
  '.trash',
  'thumbs',
  '@eadir'
]);

const autoScanState = {
  isRunning: false,
  timer: null,
  lastRunAt: null,
  lastSummary: null
};

function getAutoScanSettings() {
  const enabledRow = db.prepare("SELECT value FROM admin_config WHERE key = 'auto_scan_enabled'").get();
  const intervalRow = db.prepare("SELECT value FROM admin_config WHERE key = 'auto_scan_interval_minutes'").get();

  const envInterval = Number.parseInt(process.env.AUTO_SCAN_INTERVAL_MINUTES || '0', 10);
  const rawInterval = intervalRow ? Number.parseInt(intervalRow.value, 10) : envInterval;
  const intervalMinutes = ALLOWED_SCAN_INTERVALS.has(rawInterval) ? rawInterval : 0;
  const enabled = enabledRow
    ? enabledRow.value === '1' && intervalMinutes > 0
    : intervalMinutes > 0;

  return {
    enabled,
    intervalMinutes: enabled ? intervalMinutes : intervalMinutes || 30
  };
}

function saveAutoScanSettings(enabled, intervalMinutes) {
  const safeInterval = ALLOWED_SCAN_INTERVALS.has(intervalMinutes) ? intervalMinutes : 30;
  const safeEnabled = Boolean(enabled) && safeInterval > 0;

  const upsert = db.prepare(`
    INSERT INTO admin_config (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `);
  const tx = db.transaction(() => {
    upsert.run('auto_scan_enabled', safeEnabled ? '1' : '0');
    upsert.run('auto_scan_interval_minutes', String(safeInterval));
  });
  tx();
  reschedulePeriodicAutoScan();
  return { enabled: safeEnabled, intervalMinutes: safeInterval };
}

function collectSupportedFilesInFolder(rootDir, recursive, depth, collector) {
  if (depth > MAX_SCAN_DEPTH || collector.length >= MAX_SCAN_FILES_PER_RUN) return;
  let entries;
  try {
    entries = fs.readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    if (collector.length >= MAX_SCAN_FILES_PER_RUN) break;
    if (!entry.name || entry.name.startsWith('.') || entry.name.startsWith('~$') || entry.isSymbolicLink()) continue;

    const fullPath = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      if (!recursive) continue;
      if (SKIPPED_SCAN_DIR_NAMES.has(entry.name.toLowerCase())) continue;
      collectSupportedFilesInFolder(fullPath, true, depth + 1, collector);
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      if (SUPPORTED_SCAN_EXTENSIONS.has(ext)) {
        collector.push({ fullPath, ext, fileName: entry.name });
      }
    }
  }
}

function runAutoScan({ folderId = null, trigger = 'manual' } = {}) {
  if (autoScanState.isRunning) {
    return {
      ok: false,
      busy: true,
      error: 'عملية الفحص التلقائي قيد التنفيذ حالياً، يرجى الانتظار لحظات.'
    };
  }

  autoScanState.isRunning = true;
  const startedAt = new Date().toISOString();

  try {
    const folders = folderId
      ? db.prepare('SELECT * FROM scan_folders WHERE id = ?').all(folderId)
      : db.prepare('SELECT * FROM scan_folders WHERE enabled = 1 ORDER BY id ASC').all();

    if (folders.length === 0) {
      const emptySummary = {
        ok: true,
        trigger,
        startedAt,
        finishedAt: new Date().toISOString(),
        foldersScanned: 0,
        filesDiscovered: 0,
        addedCount: 0,
        skippedDuplicates: 0,
        folderResults: [],
        message: 'لا توجد مجلدات مفعّلة للفحص التلقائي. أضف مجلداً أولاً من لوحة التحكم.'
      };
      autoScanState.lastRunAt = emptySummary.finishedAt;
      autoScanState.lastSummary = emptySummary;
      return emptySummary;
    }

    // Build normalized deduplication set of all existing media_path entries
    const existingRows = db.prepare('SELECT media_path FROM media_items WHERE media_path IS NOT NULL').all();
    const existingPathKeys = new Set();
    for (const row of existingRows) {
      const key = normalizePathForDedupe(row.media_path);
      if (key) existingPathKeys.add(key);
    }

    const insertItemStmt = db.prepare(`
      INSERT INTO media_items (
        title, category, description, poster_path, media_path, media_type, duration, release_year, featured
      ) VALUES (
        @title, @category, @description, NULL, @media_path, @media_type, @duration, @release_year, 0
      )
    `);
    const updateFolderStatsStmt = db.prepare(`
      UPDATE scan_folders
      SET last_scanned_at = ?, last_added_count = ?
      WHERE id = ?
    `);

    let totalFilesDiscovered = 0;
    let totalAdded = 0;
    let totalSkipped = 0;
    const folderResults = [];

    for (const folder of folders) {
      const validation = resolveMediaDirectoryPath(folder.folder_path);
      if (!validation.ok) {
        folderResults.push({
          id: folder.id,
          folderPath: folder.folder_path,
          category: folder.category,
          ok: false,
          error: validation.error,
          discovered: 0,
          added: 0,
          skipped: 0
        });
        continue;
      }

      const discoveredFiles = [];
      collectSupportedFilesInFolder(validation.resolvedPath, Boolean(folder.recursive), 0, discoveredFiles);
      totalFilesDiscovered += discoveredFiles.length;

      let folderAdded = 0;
      let folderSkipped = 0;
      const newRecords = [];

      for (const fileInfo of discoveredFiles) {
        const dedupeKey = normalizePathForDedupe(fileInfo.fullPath);
        if (!dedupeKey || existingPathKeys.has(dedupeKey)) {
          folderSkipped += 1;
          continue;
        }

        let stat;
        try {
          stat = fs.statSync(fileInfo.fullPath);
          if (!stat.isFile() || stat.size <= 0) continue;
        } catch {
          continue;
        }

        const category = inferCategoryFromFolderPath(fileInfo.fullPath, folder.category, fileInfo.ext);
        const mediaType = classifyMediaTypeByExtension(fileInfo.ext);
        const cleanTitle = cleanTitleFromFilename(fileInfo.fileName);
        const releaseYear = extractYearFromFilename(fileInfo.fileName);
        const sizeFormatted = formatFileSize(stat.size);
        const extLabel = fileInfo.ext.replace('.', '').toUpperCase();
        const folderLabel = path.basename(path.dirname(fileInfo.fullPath));

        newRecords.push({
          title: cleanTitle,
          category,
          description: `تمت إضافته تلقائياً عبر الفحص التلقائي من مجلد «${folderLabel}» بصيغة ${extLabel}${sizeFormatted ? ` (${sizeFormatted})` : ''}.`,
          media_path: fileInfo.fullPath,
          media_type: mediaType,
          duration: sizeFormatted,
          release_year: releaseYear
        });

        existingPathKeys.add(dedupeKey);
        folderAdded += 1;
      }

      const nowIso = new Date().toISOString();
      const insertTx = db.transaction((items) => {
        for (const rec of items) {
          insertItemStmt.run(rec);
        }
        updateFolderStatsStmt.run(nowIso, items.length, folder.id);
      });
      insertTx(newRecords);

      totalAdded += folderAdded;
      totalSkipped += folderSkipped;
      folderResults.push({
        id: folder.id,
        folderPath: validation.resolvedPath,
        category: folder.category,
        ok: true,
        discovered: discoveredFiles.length,
        added: folderAdded,
        skipped: folderSkipped
      });
    }

    const finishedAt = new Date().toISOString();
    const summary = {
      ok: true,
      trigger,
      startedAt,
      finishedAt,
      foldersScanned: folders.length,
      filesDiscovered: totalFilesDiscovered,
      addedCount: totalAdded,
      skippedDuplicates: totalSkipped,
      folderResults,
      message:
        totalAdded > 0
          ? `تم اكتشاف وإضافة ${totalAdded} مادة جديدة بنجاح (وتجاهل ${totalSkipped} ملفاً موجوداً مسبقاً).`
          : `اكتمل الفحص: لا توجد ملفات جديدة (تم التحقق من ${totalFilesDiscovered} ملفاً).`
    };
    autoScanState.lastRunAt = finishedAt;
    autoScanState.lastSummary = summary;
    return summary;
  } finally {
    autoScanState.isRunning = false;
  }
}

function reschedulePeriodicAutoScan() {
  if (autoScanState.timer) {
    clearInterval(autoScanState.timer);
    autoScanState.timer = null;
  }
  const settings = getAutoScanSettings();
  if (settings.enabled && settings.intervalMinutes > 0) {
    const intervalMs = settings.intervalMinutes * 60 * 1000;
    autoScanState.timer = setInterval(() => {
      try {
        const result = runAutoScan({ trigger: 'scheduled' });
        if (result.ok && result.addedCount > 0) {
          console.log(`[Auto-Scan] تمت إضافة ${result.addedCount} مادة جديدة تلقائياً (${result.finishedAt})`);
        }
      } catch (err) {
        console.error('[Auto-Scan] خطأ أثناء الفحص الدوري:', err.message);
      }
    }, intervalMs);
    if (typeof autoScanState.timer.unref === 'function') {
      autoScanState.timer.unref();
    }
  }
}

// Seed optional AUTO_SCAN_DIRS from .env on initial boot when scan_folders is empty
(function seedAutoScanFoldersFromEnv() {
  const existingFolders = db.prepare('SELECT COUNT(*) AS count FROM scan_folders').get();
  if (existingFolders.count > 0) return;

  const envDirs = (process.env.AUTO_SCAN_DIRS || '').trim();
  if (envDirs) {
    const entries = envDirs.split(';').map((s) => s.trim()).filter(Boolean);
    const insertStmt = db.prepare(
      'INSERT OR IGNORE INTO scan_folders (folder_path, category, recursive, enabled) VALUES (?, ?, 1, 1)'
    );
    for (const entry of entries) {
      const [rawPath, rawCat] = entry.split('|').map((s) => (s || '').trim());
      if (!rawPath) continue;
      const check = resolveMediaDirectoryPath(rawPath);
      if (!check.ok) continue;
      const safeCat = rawCat && VALID_CATEGORIES.includes(rawCat) ? rawCat : 'auto';
      insertStmt.run(check.resolvedPath, safeCat);
    }
  }
})();

function sanitizeRelativeFilename(input) {
  if (!input || typeof input !== 'string') return null;
  const cleaned = input.trim().replace(/\\/g, '/').replace(/^\/+/, '');
  if (!cleaned || cleaned.includes('..') || cleaned.includes('\0')) {
    return null;
  }
  return cleaned;
}

function buildSafeContentDisposition(dispositionType, filename) {
  const baseName = path.basename(filename || 'file').replace(/[\r\n"\\;]/g, '_');
  const asciiFallback = baseName.replace(/[^\x20-\x7E]/g, '_') || 'download';
  const encodedUtf8 = encodeURIComponent(baseName).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`
  );
  return `${dispositionType}; filename="${asciiFallback}"; filename*=UTF-8''${encodedUtf8}`;
}

function formatFileSize(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let idx = 0;
  let value = bytes;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  return `${value >= 10 || idx === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[idx]}`;
}

function getLanAddresses() {
  const interfaces = os.networkInterfaces();
  const addresses = [];
  for (const [name, list] of Object.entries(interfaces)) {
    if (!list) continue;
    for (const net of list) {
      if (net.family === 'IPv4' && !net.internal) {
        addresses.push({ name, address: net.address, url: `http://${net.address}:${PORT}` });
      }
    }
  }
  return addresses;
}

function listAvailableMediaFiles(dirPath, prefix = '') {
  const results = [];
  if (!fs.existsSync(dirPath)) return results;
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      results.push(...listAvailableMediaFiles(full, rel));
    } else if (entry.isFile()) {
      results.push(rel);
    }
  }
  return results.slice(0, 200);
}

function isNonVisualItem(mediaType, mediaPath) {
  if (mediaType === 'software' || mediaType === 'archive') {
    return true;
  }
  if (mediaPath) {
    const ext = path.extname(mediaPath).toLowerCase();
    if (NON_VISUAL_EXTENSIONS.has(ext)) {
      return true;
    }
  }
  return false;
}

function detectImageExtensionFromMagicBytes(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;
  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return '.jpg';
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return '.png';
  }
  // WEBP: RIFF....WEBP
  if (
    buffer.slice(0, 4).toString('ascii') === 'RIFF' &&
    buffer.slice(8, 12).toString('ascii') === 'WEBP'
  ) {
    return '.webp';
  }
  return null;
}

function mapItemForClient(row, { includeAdminFields = false } = {}) {
  let hasLocalFile = false;
  let fileSize = null;
  let fileSizeFormatted = '';
  let fileName = null;
  let mimeType = null;

  if (row.media_path) {
    const inspection = inspectMediaFileOnDisk(row.media_path);
    if (inspection.exists) {
      hasLocalFile = true;
      fileSize = inspection.fileSize;
      fileSizeFormatted = inspection.fileSizeFormatted;
      fileName = inspection.fileName;
      mimeType = inspection.mimeType;
    }
  }

  let posterUrl = null;
  if (row.poster_path) {
    const cleanPoster = sanitizeRelativeFilename(row.poster_path);
    if (cleanPoster) {
      const resolvedPoster = resolveConfinedPath(POSTERS_DIR, cleanPoster);
      if (resolvedPoster && fs.existsSync(resolvedPoster)) {
        posterUrl = `/posters/${cleanPoster.split('/').map(encodeURIComponent).join('/')}`;
      }
    }
  }

  const downloadableOnly = isNonVisualItem(row.media_type, row.media_path);

  const mapped = {
    id: row.id,
    title: row.title,
    category: row.category,
    description: row.description,
    posterUrl,
    posterPath: includeAdminFields ? row.poster_path : null,
    mediaPath: includeAdminFields ? row.media_path : null,
    mediaType: row.media_type,
    isDownloadableOnly: downloadableOnly,
    duration: row.duration || fileSizeFormatted || '',
    fileSize,
    fileSizeFormatted,
    fileName,
    mimeType,
    releaseYear: row.release_year,
    views: row.views,
    featured: Boolean(row.featured),
    createdAt: row.created_at,
    hasStream: hasLocalFile && !downloadableOnly && row.media_type !== 'article',
    hasFile: hasLocalFile,
    streamUrl: hasLocalFile ? `/stream/${row.id}` : null,
    downloadUrl: hasLocalFile ? `/download/${row.id}` : null
  };
  return mapped;
}

// ============================================================================
// Express App Setup
// ============================================================================
const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '8mb' }));

// Security headers suitable for LAN browser access
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  next();
});

// Serve bundled HTML reliably in both standard Node.js and pkg Windows snapshot
function sendBundledHtml(res, fileName) {
  const target = path.join(PUBLIC_DIR, fileName);
  if (IS_PKG) {
    try {
      const html = fs.readFileSync(target, 'utf8');
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return res.send(html);
    } catch {
      return res.status(404).send('Not Found');
    }
  }
  return res.sendFile(target);
}

app.get(['/', '/index.html'], (req, res) => sendBundledHtml(res, 'index.html'));
app.get(['/admin', '/admin.html'], (req, res) => sendBundledHtml(res, 'admin.html'));

// Serve any additional static frontend assets from bundled public/
app.use(express.static(PUBLIC_DIR, { index: 'index.html' }));

// Confined poster file endpoint
app.get('/posters/*', (req, res) => {
  const requested = req.params[0];
  const resolved = resolveConfinedPath(POSTERS_DIR, requested);
  if (!resolved || !fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
    return res.status(404).json({ error: 'Poster not found' });
  }
  const contentType = mime.lookup(resolved) || 'image/jpeg';
  res.setHeader('Content-Type', contentType);
  res.setHeader('Cache-Control', 'public, max-age=86400');
  return res.sendFile(resolved);
});

// ============================================================================
// Admin Authentication Routes (/api/admin/auth/*)
// ============================================================================
app.get('/api/admin/auth/status', (req, res) => {
  const needsSetup = isAdminSetupRequired();
  const session = needsSetup ? null : getActiveSessionFromRequest(req);
  return res.json({
    needsSetup,
    authenticated: Boolean(session),
    remembered: Boolean(session && session.remember),
    envConfigured: Boolean(getEnvAdminPassword())
  });
});

// First-run one-time admin password setup (locks automatically once claimed or when ADMIN_PASSWORD env is set)
app.post('/api/admin/auth/setup', (req, res) => {
  if (!verifyMutationCsrf(req)) {
    return res.status(403).json({ error: 'طلب غير مصرح به' });
  }
  if (!isAdminSetupRequired()) {
    return res.status(409).json({ error: 'تم إعداد كلمة مرور المدير مسبقاً' });
  }
  const { password, remember = true } = req.body || {};
  if (typeof password !== 'string' || password.trim().length < 6 || password.length > 128) {
    return res.status(400).json({ error: 'يجب أن تتكون كلمة المرور من 6 أحرف على الأقل' });
  }

  const hash = hashPasswordScrypt(password);
  const insertResult = db
    .prepare("INSERT OR IGNORE INTO admin_config (key, value) VALUES ('admin_password_hash', ?)")
    .run(hash);

  if (insertResult.changes === 0) {
    return res.status(409).json({ error: 'تم إعداد كلمة مرور المدير مسبقاً' });
  }

  const session = createAdminSession(Boolean(remember));
  setSessionCookie(req, res, session.rawToken, Boolean(remember), session.ttlMs);
  return res.status(201).json({
    authenticated: true,
    remembered: Boolean(remember),
    message: 'تم إعداد كلمة مرور المدير وتسجيل الدخول بنجاح'
  });
});

// Lightweight in-memory brute-force protection for Admin Login (10 attempts / 15 min per IP)
const LOGIN_RATE_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_RATE_MAX_ATTEMPTS = 10;
const loginAttemptsByIp = new Map();

function getClientIp(req) {
  return String(req.ip || req.socket?.remoteAddress || 'unknown');
}

function isLoginRateLimited(ip) {
  const now = Date.now();
  const entry = loginAttemptsByIp.get(ip);
  if (!entry) return false;
  if (now - entry.windowStart >= LOGIN_RATE_WINDOW_MS) {
    loginAttemptsByIp.delete(ip);
    return false;
  }
  return entry.count >= LOGIN_RATE_MAX_ATTEMPTS;
}

function recordFailedLoginAttempt(ip) {
  const now = Date.now();
  const entry = loginAttemptsByIp.get(ip);
  if (!entry || now - entry.windowStart >= LOGIN_RATE_WINDOW_MS) {
    loginAttemptsByIp.set(ip, { count: 1, windowStart: now });
  } else {
    entry.count += 1;
  }
}

function clearLoginAttempts(ip) {
  loginAttemptsByIp.delete(ip);
}

// Admin Login
app.post('/api/admin/auth/login', (req, res) => {
  if (!verifyMutationCsrf(req)) {
    return res.status(403).json({ error: 'طلب غير مصرح به' });
  }
  if (isAdminSetupRequired()) {
    return res.status(409).json({ error: 'يرجى إعداد كلمة مرور المدير أولاً', needsSetup: true });
  }

  const clientIp = getClientIp(req);
  if (isLoginRateLimited(clientIp)) {
    return res.status(429).json({ error: 'تم تجاوز عدد محاولات الدخول المسموح بها. يرجى الانتظار 15 دقيقة.' });
  }

  const { password, remember = true } = req.body || {};
  if (!verifyAdminPassword(password)) {
    recordFailedLoginAttempt(clientIp);
    return res.status(401).json({ error: 'كلمة مرور المدير غير صحيحة' });
  }

  clearLoginAttempts(clientIp);
  const session = createAdminSession(Boolean(remember));
  setSessionCookie(req, res, session.rawToken, Boolean(remember), session.ttlMs);
  return res.json({
    authenticated: true,
    remembered: Boolean(remember),
    message: 'تم تسجيل الدخول إلى لوحة تحكم مجلة الكامل'
  });
});

// Admin Logout
app.post('/api/admin/auth/logout', (req, res) => {
  if (!verifyMutationCsrf(req)) {
    return res.status(403).json({ error: 'طلب غير مصرح به' });
  }
  const session = getActiveSessionFromRequest(req);
  if (session) {
    db.prepare('DELETE FROM admin_sessions WHERE token_hash = ?').run(session.token_hash);
  }
  clearSessionCookie(req, res);
  return res.json({ authenticated: false });
});

// ============================================================================
// Admin Management Routes (Protected by requireAdminAuth)
// ============================================================================

// Dashboard Statistics & Category Distribution
app.get('/api/admin/dashboard', requireAdminAuth, (req, res) => {
  const totals = db
    .prepare('SELECT COUNT(*) AS totalItems, COALESCE(SUM(views), 0) AS totalViews FROM media_items')
    .get();

  const categoryRows = db
    .prepare(`
      SELECT category, COUNT(*) AS count, COALESCE(SUM(views), 0) AS views
      FROM media_items
      GROUP BY category
    `)
    .all();

  const catMap = new Map(categoryRows.map((r) => [r.category, r]));
  const allRows = db.prepare('SELECT id, media_path FROM media_items').all();
  let linkedFilesCount = 0;
  for (const row of allRows) {
    if (row.media_path && inspectMediaFileOnDisk(row.media_path).exists) {
      linkedFilesCount += 1;
    }
  }

  const categoryDistribution = VALID_CATEGORIES.map((name) => {
    const stat = catMap.get(name) || { count: 0, views: 0 };
    const percent = totals.totalItems > 0 ? Math.round((stat.count / totals.totalItems) * 100) : 0;
    return {
      name,
      count: stat.count,
      views: stat.views,
      percent
    };
  });

  return res.json({
    totalItems: totals.totalItems,
    totalViews: totals.totalViews,
    linkedFilesCount,
    categoryDistribution,
    lanAddresses: getLanAddresses(),
    mediaDir: MEDIA_DIR,
    postersDir: POSTERS_DIR,
    availableMediaFiles: listAvailableMediaFiles(MEDIA_DIR),
    availablePosterFiles: listAvailableMediaFiles(POSTERS_DIR)
  });
});

// Verify a Windows or relative disk path BEFORE saving
app.post('/api/admin/verify-path', requireAdminAuth, (req, res) => {
  const { filePath } = req.body || {};
  if (typeof filePath !== 'string' || filePath.trim().length === 0) {
    return res.status(400).json({ exists: false, error: 'يرجى إدخال مسار الملف أولاً' });
  }
  const result = inspectMediaFileOnDisk(filePath);
  if (!result.exists) {
    return res.status(404).json(result);
  }
  return res.json(result);
});

// Upload a poster image (validated JPEG / PNG / WEBP up to 5MB, saved in POSTERS_DIR)
app.post('/api/admin/upload-poster', requireAdminAuth, (req, res) => {
  const { dataUrl } = req.body || {};
  if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/')) {
    return res.status(400).json({ error: 'يرجى اختيار ملف صورة صالح (JPG / PNG / WEBP)' });
  }

  const commaIndex = dataUrl.indexOf(',');
  if (commaIndex === -1) {
    return res.status(400).json({ error: 'بيانات الصورة غير صالحة' });
  }

  const base64Payload = dataUrl.slice(commaIndex + 1);
  let buffer;
  try {
    buffer = Buffer.from(base64Payload, 'base64');
  } catch {
    return res.status(400).json({ error: 'تعذر فك ترميز الصورة' });
  }

  const MAX_POSTER_BYTES = 5 * 1024 * 1024;
  if (buffer.length === 0 || buffer.length > MAX_POSTER_BYTES) {
    return res.status(400).json({ error: 'حجم صورة الغلاف يجب أن لا يتجاوز 5 ميجابايت' });
  }

  const ext = detectImageExtensionFromMagicBytes(buffer);
  if (!ext) {
    return res.status(400).json({ error: 'نوع الصورة غير مدعوم. الأنواع المدعومة: JPG و PNG و WEBP' });
  }

  const fileName = `poster_${Date.now()}_${crypto.randomBytes(6).toString('hex')}${ext}`;
  const targetPath = resolveConfinedPath(POSTERS_DIR, fileName);
  if (!targetPath) {
    return res.status(500).json({ error: 'تعذر حفظ صورة الغلاف' });
  }

  fs.writeFileSync(targetPath, buffer);
  return res.status(201).json({
    posterPath: fileName,
    posterUrl: `/posters/${encodeURIComponent(fileName)}`
  });
});

// ============================================================================
// Admin Auto-Scan Routes (/api/admin/scan/* — Protected by requireAdminAuth)
// ============================================================================
function listScanFoldersWithStatus() {
  const rows = db.prepare('SELECT * FROM scan_folders ORDER BY id DESC').all();
  return rows.map((row) => {
    const check = resolveMediaDirectoryPath(row.folder_path);
    return {
      id: row.id,
      folderPath: row.folder_path,
      category: row.category,
      recursive: Boolean(row.recursive),
      enabled: Boolean(row.enabled),
      existsOnDisk: check.ok,
      diskError: check.ok ? null : check.error,
      lastScannedAt: row.last_scanned_at,
      lastAddedCount: row.last_added_count,
      createdAt: row.created_at
    };
  });
}

app.get('/api/admin/scan/config', requireAdminAuth, (req, res) => {
  return res.json({
    folders: listScanFoldersWithStatus(),
    settings: getAutoScanSettings(),
    supportedExtensions: Array.from(SUPPORTED_SCAN_EXTENSIONS).sort(),
    isRunning: autoScanState.isRunning,
    lastRunAt: autoScanState.lastRunAt,
    lastSummary: autoScanState.lastSummary
  });
});

app.post('/api/admin/scan/folders', requireAdminAuth, (req, res) => {
  const { folderPath, category = 'auto', recursive = true } = req.body || {};
  const check = resolveMediaDirectoryPath(folderPath);
  if (!check.ok) {
    return res.status(400).json({ error: check.error });
  }

  const safeCategory =
    category === 'auto' || VALID_CATEGORIES.includes(category) ? category : null;
  if (!safeCategory) {
    return res.status(400).json({ error: 'القسم المختار للمجلد غير صالح' });
  }

  const candidateKey = normalizePathForDedupe(check.resolvedPath);
  const existingFolders = db.prepare('SELECT folder_path FROM scan_folders').all();
  if (existingFolders.some((f) => normalizePathForDedupe(f.folder_path) === candidateKey)) {
    return res.status(409).json({ error: 'هذا المجلد مضاف مسبقاً في قائمة الفحص التلقائي' });
  }

  try {
    const info = db
      .prepare('INSERT INTO scan_folders (folder_path, category, recursive, enabled) VALUES (?, ?, ?, 1)')
      .run(check.resolvedPath, safeCategory, recursive ? 1 : 0);

    return res.status(201).json({
      id: info.lastInsertRowid,
      folders: listScanFoldersWithStatus(),
      message: 'تمت إضافة المجلد إلى قائمة الفحص التلقائي بنجاح'
    });
  } catch (err) {
    if (String(err.message || '').includes('UNIQUE')) {
      return res.status(409).json({ error: 'هذا المجلد مضاف مسبقاً في قائمة الفحص التلقائي' });
    }
    return res.status(500).json({ error: 'تعذر حفظ المجلد في قاعدة البيانات' });
  }
});

app.patch('/api/admin/scan/folders/:id', requireAdminAuth, (req, res) => {
  const id = Number.parseInt(req.params.id, 10);
  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ error: 'معرّف المجلد غير صالح' });
  }
  const existing = db.prepare('SELECT * FROM scan_folders WHERE id = ?').get(id);
  if (!existing) {
    return res.status(404).json({ error: 'المجلد غير موجود في قائمة الفحص' });
  }

  const nextEnabled =
    typeof req.body?.enabled === 'boolean' ? (req.body.enabled ? 1 : 0) : existing.enabled;
  const nextRecursive =
    typeof req.body?.recursive === 'boolean' ? (req.body.recursive ? 1 : 0) : existing.recursive;
  let nextCategory = existing.category;
  if (typeof req.body?.category === 'string') {
    if (req.body.category === 'auto' || VALID_CATEGORIES.includes(req.body.category)) {
      nextCategory = req.body.category;
    } else {
      return res.status(400).json({ error: 'القسم غير صالح' });
    }
  }

  db.prepare('UPDATE scan_folders SET enabled = ?, recursive = ?, category = ? WHERE id = ?').run(
    nextEnabled,
    nextRecursive,
    nextCategory,
    id
  );

  return res.json({
    folders: listScanFoldersWithStatus(),
    message: 'تم تحديث إعدادات المجلد'
  });
});

app.delete('/api/admin/scan/folders/:id', requireAdminAuth, (req, res) => {
  const id = Number.parseInt(req.params.id, 10);
  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ error: 'معرّف المجلد غير صالح' });
  }
  const info = db.prepare('DELETE FROM scan_folders WHERE id = ?').run(id);
  if (info.changes === 0) {
    return res.status(404).json({ error: 'المجلد غير موجود في قائمة الفحص' });
  }
  return res.json({
    deleted: true,
    folders: listScanFoldersWithStatus(),
    message: 'تمت إزالة المجلد من الفحص التلقائي (دون حذف الملفات من القرص)'
  });
});

app.put('/api/admin/scan/settings', requireAdminAuth, (req, res) => {
  const { enabled, intervalMinutes } = req.body || {};
  const parsedInterval = Number.parseInt(String(intervalMinutes ?? 30), 10);
  if (!ALLOWED_SCAN_INTERVALS.has(parsedInterval)) {
    return res.status(400).json({ error: 'فترة الفحص الدوري غير صالحة' });
  }
  const updated = saveAutoScanSettings(Boolean(enabled), parsedInterval);
  return res.json({
    settings: updated,
    message: updated.enabled
      ? `تم تفعيل الفحص الدوري التلقائي كل ${updated.intervalMinutes} دقيقة`
      : 'تم إيقاف الفحص الدوري التلقائي (يبقى زر «فحص الآن» متاحاً في أي وقت)'
  });
});

app.post('/api/admin/scan/run', requireAdminAuth, (req, res) => {
  const rawFolderId = req.body?.folderId;
  let folderId = null;
  if (rawFolderId !== undefined && rawFolderId !== null && rawFolderId !== '') {
    const parsed = Number.parseInt(String(rawFolderId), 10);
    if (!Number.isInteger(parsed) || parsed <= 0) {
      return res.status(400).json({ error: 'معرّف المجلد غير صالح' });
    }
    folderId = parsed;
  }

  const result = runAutoScan({ folderId, trigger: 'manual' });
  if (!result.ok && result.busy) {
    return res.status(409).json(result);
  }
  return res.json({
    ...result,
    folders: listScanFoldersWithStatus()
  });
});

// ============================================================================
// Public Read REST API Endpoints
// ============================================================================
app.get('/api/server-info', (req, res) => {
  const stats = db
    .prepare('SELECT COUNT(*) AS totalItems, COALESCE(SUM(views), 0) AS totalViews FROM media_items')
    .get();

  res.json({
    name: 'مجلة الكامل',
    port: PORT,
    host: HOST,
    platform: os.platform(),
    lanAddresses: getLanAddresses(),
    totalItems: stats.totalItems,
    totalViews: stats.totalViews
  });
});

app.get('/api/highlights', (req, res) => {
  const limitRaw = Number.parseInt(String(req.query.limit || '8'), 10);
  const limit = Number.isInteger(limitRaw) && limitRaw >= 1 && limitRaw <= 24 ? limitRaw : 8;

  const latestRows = db
    .prepare('SELECT * FROM media_items ORDER BY datetime(created_at) DESC, id DESC LIMIT ?')
    .all(limit);

  const mostViewedRows = db
    .prepare('SELECT * FROM media_items ORDER BY views DESC, id DESC LIMIT ?')
    .all(limit);

  return res.json({
    latest: latestRows.map((row) => mapItemForClient(row)),
    mostViewed: mostViewedRows.map((row) => mapItemForClient(row))
  });
});

app.get('/api/categories', (req, res) => {
  const rows = db
    .prepare('SELECT category, COUNT(*) AS count FROM media_items GROUP BY category')
    .all();

  const countMap = new Map(rows.map((r) => [r.category, r.count]));
  const totalCount = rows.reduce((sum, r) => sum + r.count, 0);

  const categories = [
    { name: 'الكل', count: totalCount },
    ...VALID_CATEGORIES.map((name) => ({
      name,
      count: countMap.get(name) || 0
    }))
  ];

  res.json({ categories });
});

app.get('/api/items', (req, res) => {
  const isAdmin = Boolean(getActiveSessionFromRequest(req));
  const category = typeof req.query.category === 'string' ? req.query.category.trim() : 'الكل';
  const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  const mediaType = typeof req.query.mediaType === 'string' ? req.query.mediaType.trim() : '';
  const sort = req.query.sort === 'views' ? 'views DESC, id DESC' : 'id DESC';

  const conditions = [];
  const params = {};

  if (category && category !== 'الكل') {
    if (!VALID_CATEGORIES.includes(category)) {
      return res.status(400).json({ error: 'قسم غير صالح' });
    }
    conditions.push('category = @category');
    params.category = category;
  }

  if (mediaType && mediaType !== 'all') {
    if (!VALID_MEDIA_TYPES.has(mediaType)) {
      return res.status(400).json({ error: 'نوع محتوى غير صالح' });
    }
    conditions.push('media_type = @mediaType');
    params.mediaType = mediaType;
  }

  if (q) {
    if (isAdmin) {
      conditions.push('(title LIKE @query OR description LIKE @query OR category LIKE @query OR COALESCE(media_path, \'\') LIKE @query)');
    } else {
      conditions.push('(title LIKE @query OR description LIKE @query OR category LIKE @query)');
    }
    params.query = `%${q}%`;
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const stmt = db.prepare(`SELECT * FROM media_items ${whereClause} ORDER BY ${sort}`);
  const rows = stmt.all(params);

  return res.json({
    items: rows.map((row) => mapItemForClient(row, { includeAdminFields: isAdmin })),
    total: rows.length
  });
});

app.get('/api/items/:id', (req, res) => {
  const isAdmin = Boolean(getActiveSessionFromRequest(req));
  const id = Number.parseInt(req.params.id, 10);
  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ error: 'معرّف غير صالح' });
  }
  const row = db.prepare('SELECT * FROM media_items WHERE id = ?').get(id);
  if (!row) {
    return res.status(404).json({ error: 'المحتوى غير موجود' });
  }
  return res.json({ item: mapItemForClient(row, { includeAdminFields: isAdmin }) });
});

app.post('/api/items/:id/view', (req, res) => {
  const id = Number.parseInt(req.params.id, 10);
  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ error: 'معرّف غير صالح' });
  }
  const info = db.prepare('UPDATE media_items SET views = views + 1 WHERE id = ?').run(id);
  if (info.changes === 0) {
    return res.status(404).json({ error: 'المحتوى غير موجود' });
  }
  const updated = db.prepare('SELECT * FROM media_items WHERE id = ?').get(id);
  return res.json({ item: mapItemForClient(updated) });
});

// ============================================================================
// Admin CRUD Endpoints (Create, Update, Delete — Direct Disk Verification)
// ============================================================================
function validateAndPrepareItemPayload(body) {
  const {
    title,
    category,
    description = '',
    posterPath = null,
    mediaPath = null,
    mediaType = 'video',
    duration = '',
    releaseYear = new Date().getFullYear(),
    featured = false
  } = body || {};

  if (typeof title !== 'string' || title.trim().length < 2 || title.trim().length > 180) {
    return { ok: false, status: 400, error: 'يرجى إدخال عنوان صالح (بين حرفين و180 حرفاً)' };
  }
  if (!VALID_CATEGORIES.includes(category)) {
    return { ok: false, status: 400, error: 'يرجى اختيار قسم صحيح من الأقسام المعتمدة' };
  }
  if (!VALID_MEDIA_TYPES.has(mediaType)) {
    return { ok: false, status: 400, error: 'نوع التشغيل أو المحتوى غير صالح' };
  }

  let safePoster = null;
  if (typeof posterPath === 'string' && posterPath.trim().length > 0) {
    safePoster = sanitizeRelativeFilename(posterPath);
    if (!safePoster) {
      return { ok: false, status: 400, error: 'مسار صورة الغلاف غير صالح' };
    }
    const resolvedPoster = resolveConfinedPath(POSTERS_DIR, safePoster);
    if (!resolvedPoster || !fs.existsSync(resolvedPoster)) {
      return { ok: false, status: 400, error: 'ملف صورة الغلاف غير موجود داخل مجلد posters' };
    }
  }

  let verifiedMediaPath = null;
  let inferredDuration = typeof duration === 'string' ? duration.trim().slice(0, 40) : '';
  if (typeof mediaPath === 'string' && mediaPath.trim().length > 0) {
    const check = inspectMediaFileOnDisk(mediaPath);
    if (!check.exists) {
      return { ok: false, status: 400, error: check.error || 'الملف غير موجود على القرص' };
    }
    verifiedMediaPath = check.storedPath;
    if (!inferredDuration && check.fileSizeFormatted) {
      inferredDuration = check.fileSizeFormatted;
    }
  }

  const parsedYear = Number.parseInt(String(releaseYear), 10);
  const safeYear =
    Number.isInteger(parsedYear) && parsedYear >= 1900 && parsedYear <= 2100
      ? parsedYear
      : new Date().getFullYear();

  return {
    ok: true,
    data: {
      title: title.trim(),
      category,
      description: typeof description === 'string' ? description.trim().slice(0, 5000) : '',
      poster_path: safePoster,
      media_path: verifiedMediaPath,
      media_type: mediaType,
      duration: inferredDuration,
      release_year: safeYear,
      featured: featured ? 1 : 0
    }
  };
}

// Create Item (Admin Only)
app.post('/api/items', requireAdminAuth, (req, res) => {
  const prepared = validateAndPrepareItemPayload(req.body);
  if (!prepared.ok) {
    return res.status(prepared.status).json({ error: prepared.error });
  }

  const stmt = db.prepare(`
    INSERT INTO media_items (
      title, category, description, poster_path, media_path, media_type, duration, release_year, featured
    ) VALUES (
      @title, @category, @description, @poster_path, @media_path, @media_type, @duration, @release_year, @featured
    )
  `);

  const result = stmt.run(prepared.data);
  const created = db.prepare('SELECT * FROM media_items WHERE id = ?').get(result.lastInsertRowid);
  return res.status(201).json({ item: mapItemForClient(created, { includeAdminFields: true }) });
});

// Update Existing Item (Admin Only)
app.put('/api/items/:id', requireAdminAuth, (req, res) => {
  const id = Number.parseInt(req.params.id, 10);
  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ error: 'معرّف غير صالح' });
  }
  const existing = db.prepare('SELECT * FROM media_items WHERE id = ?').get(id);
  if (!existing) {
    return res.status(404).json({ error: 'المحتوى غير موجود' });
  }

  const prepared = validateAndPrepareItemPayload(req.body);
  if (!prepared.ok) {
    return res.status(prepared.status).json({ error: prepared.error });
  }

  db.prepare(`
    UPDATE media_items
    SET title = @title,
        category = @category,
        description = @description,
        poster_path = @poster_path,
        media_path = @media_path,
        media_type = @media_type,
        duration = @duration,
        release_year = @release_year,
        featured = @featured
    WHERE id = @id
  `).run({ ...prepared.data, id });

  const updated = db.prepare('SELECT * FROM media_items WHERE id = ?').get(id);
  return res.json({ item: mapItemForClient(updated, { includeAdminFields: true }) });
});

// Delete Item (Admin Only)
app.delete('/api/items/:id', requireAdminAuth, (req, res) => {
  const id = Number.parseInt(req.params.id, 10);
  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ error: 'معرّف غير صالح' });
  }
  const info = db.prepare('DELETE FROM media_items WHERE id = ?').run(id);
  if (info.changes === 0) {
    return res.status(404).json({ error: 'المحتوى غير موجود' });
  }
  return res.json({ deleted: true, id });
});

// ============================================================================
// Direct File Download Engine (/download/:id) — Supports Direct Disk Paths
// ============================================================================
function handleFileDownload(req, res) {
  const id = Number.parseInt(req.params.id, 10);
  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ error: 'معرّف ملف غير صالح' });
  }

  const row = db.prepare('SELECT id, title, media_path FROM media_items WHERE id = ?').get(id);
  if (!row || !row.media_path) {
    return res.status(404).json({ error: 'لا يوجد ملف مرتبط بهذا العنصر للتحميل' });
  }

  const inspection = inspectMediaFileOnDisk(row.media_path);
  if (!inspection.exists) {
    return res.status(404).json({ error: 'الملف غير موجود على القرص' });
  }

  if (req.method === 'GET' && !req.headers.range) {
    db.prepare('UPDATE media_items SET views = views + 1 WHERE id = ?').run(id);
  }

  const filePath = inspection.resolvedPath;
  const downloadFilename = inspection.fileName;
  const contentType = inspection.mimeType;
  const fileSize = inspection.fileSize;

  res.setHeader('Content-Disposition', buildSafeContentDisposition('attachment', downloadFilename));
  res.setHeader('Content-Type', contentType);
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Cache-Control', 'no-cache');

  const rangeHeader = req.headers.range;
  if (rangeHeader) {
    const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
    if (match) {
      const start = match[1] ? Number.parseInt(match[1], 10) : 0;
      const end = match[2] ? Math.min(Number.parseInt(match[2], 10), fileSize - 1) : fileSize - 1;
      if (!Number.isNaN(start) && !Number.isNaN(end) && start >= 0 && start <= end && end < fileSize) {
        res.writeHead(206, {
          'Content-Range': `bytes ${start}-${end}/${fileSize}`,
          'Content-Length': end - start + 1,
          'Content-Type': contentType,
          'Content-Disposition': buildSafeContentDisposition('attachment', downloadFilename),
          'Accept-Ranges': 'bytes'
        });
        if (req.method === 'HEAD') return res.end();
        const rangeStream = fs.createReadStream(filePath, { start, end });
        rangeStream.on('error', () => {
          if (!res.headersSent) res.status(500).end();
          else res.destroy();
        });
        req.on('close', () => rangeStream.destroy());
        return rangeStream.pipe(res);
      }
    }
  }

  res.writeHead(200, {
    'Content-Length': fileSize,
    'Content-Type': contentType,
    'Content-Disposition': buildSafeContentDisposition('attachment', downloadFilename),
    'Accept-Ranges': 'bytes'
  });

  if (req.method === 'HEAD') {
    return res.end();
  }

  const stream = fs.createReadStream(filePath);
  stream.on('error', () => {
    if (!res.headersSent) res.status(500).end();
    else res.destroy();
  });
  req.on('close', () => stream.destroy());
  return stream.pipe(res);
}

app.get('/download/:id', handleFileDownload);
app.head('/download/:id', handleFileDownload);
app.get('/api/download/:id', handleFileDownload);
app.head('/api/download/:id', handleFileDownload);

// ============================================================================
// HTTP Range Requests Streaming Engine — Supports Direct Windows Disk Paths
// ============================================================================
function handleMediaStream(req, res) {
  const id = Number.parseInt(req.params.id, 10);
  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ error: 'معرّف وسائط غير صالح' });
  }

  const row = db.prepare('SELECT id, title, media_path FROM media_items WHERE id = ?').get(id);
  if (!row || !row.media_path) {
    return res.status(404).json({ error: 'لا يوجد ملف وسائط مرتبط بهذا العنصر' });
  }

  const inspection = inspectMediaFileOnDisk(row.media_path);
  if (!inspection.exists) {
    return res.status(404).json({ error: 'ملف الوسائط غير موجود على القرص' });
  }

  const filePath = inspection.resolvedPath;
  const fileSize = inspection.fileSize;
  const contentType = inspection.mimeType || 'video/mp4';
  const inlineDisposition = buildSafeContentDisposition('inline', inspection.fileName);
  const rangeHeader = req.headers.range;

  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Content-Type', contentType);
  res.setHeader('Content-Disposition', inlineDisposition);
  res.setHeader('Cache-Control', 'no-cache');

  if (!rangeHeader || fileSize === 0) {
    if (rangeHeader && fileSize === 0) {
      res.setHeader('Content-Range', 'bytes */0');
      return res.status(416).end();
    }
    res.writeHead(200, {
      'Content-Length': fileSize,
      'Content-Type': contentType,
      'Content-Disposition': inlineDisposition,
      'Accept-Ranges': 'bytes'
    });
    if (req.method === 'HEAD' || fileSize === 0) {
      return res.end();
    }
    const fullStream = fs.createReadStream(filePath);
    fullStream.on('error', () => {
      if (!res.headersSent) res.status(500).end();
      else res.destroy();
    });
    req.on('close', () => fullStream.destroy());
    return fullStream.pipe(res);
  }

  const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
  if (!match) {
    res.setHeader('Content-Range', `bytes */${fileSize}`);
    return res.status(416).end();
  }

  const startStr = match[1];
  const endStr = match[2];
  let start;
  let end;

  if (startStr === '' && endStr !== '') {
    const suffixLength = Number.parseInt(endStr, 10);
    if (Number.isNaN(suffixLength) || suffixLength <= 0) {
      res.setHeader('Content-Range', `bytes */${fileSize}`);
      return res.status(416).end();
    }
    start = Math.max(fileSize - suffixLength, 0);
    end = fileSize - 1;
  } else {
    start = Number.parseInt(startStr, 10);
    const DEFAULT_CHUNK_SIZE = 2 * 1024 * 1024;
    end = endStr !== ''
      ? Math.min(Number.parseInt(endStr, 10), fileSize - 1)
      : Math.min(start + DEFAULT_CHUNK_SIZE - 1, fileSize - 1);
  }

  if (
    Number.isNaN(start) ||
    Number.isNaN(end) ||
    start < 0 ||
    end >= fileSize ||
    start > end
  ) {
    res.setHeader('Content-Range', `bytes */${fileSize}`);
    return res.status(416).end();
  }

  const chunkSize = end - start + 1;
  res.writeHead(206, {
    'Content-Range': `bytes ${start}-${end}/${fileSize}`,
    'Accept-Ranges': 'bytes',
    'Content-Length': chunkSize,
    'Content-Type': contentType,
    'Content-Disposition': inlineDisposition
  });

  if (req.method === 'HEAD') {
    return res.end();
  }

  const stream = fs.createReadStream(filePath, { start, end });
  stream.on('error', () => {
    if (!res.headersSent) res.status(500).end();
    else res.destroy();
  });
  req.on('close', () => stream.destroy());
  return stream.pipe(res);
}

app.get('/api/stream/:id', handleMediaStream);
app.head('/api/stream/:id', handleMediaStream);
app.get('/stream/:id', handleMediaStream);
app.head('/stream/:id', handleMediaStream);

// Fallback SPA route to index.html
app.get('*', (req, res) => {
  return sendBundledHtml(res, 'index.html');
});

// ============================================================================
// Start Server on 0.0.0.0:8080 (All LAN Interfaces)
// ============================================================================
const server = app.listen(PORT, HOST, () => {
  const lanList = getLanAddresses();
  console.log('\n============================================================');
  console.log('   مجلة الكامل — الخادم المحلي للوسائط ولوحة التحكم');
  console.log('============================================================');
  console.log(`• وضع التشغيل:                  ${IS_PKG ? 'ملف تنفيذي مستقل (Alkamel-Magazine.exe)' : 'Node.js المباشر'}`);
  console.log(`• مجلد التشغيل والبيانات:       ${RUNTIME_DIR}`);
  console.log(`• الموقع الرئيسي:               http://localhost:${PORT}`);
  console.log(`• لوحة تحكم المدير:             http://localhost:${PORT}/admin.html`);
  if (lanList.length > 0) {
    console.log('• عناوين الشبكة المحلية (افتحها من أي جهاز):');
    for (const item of lanList) {
      console.log(`  - [${item.name}] ${item.url}`);
    }
  }
  console.log(`• قاعدة البيانات (SQLite):       ${DB_PATH}`);
  console.log(`• مجلد الوسائط الافتراضي:       ${MEDIA_DIR}`);
  console.log(`• مجلد البوسترات:               ${POSTERS_DIR}`);
  const scanSettings = getAutoScanSettings();
  console.log(
    `• الفحص الدوري للمجلدات:        ${scanSettings.enabled ? `مفعّل (كل ${scanSettings.intervalMinutes} دقيقة)` : 'يدوي (من لوحة التحكم)'}`
  );
  console.log('============================================================\n');

  // Start periodic Auto-Scan scheduler if enabled
  reschedulePeriodicAutoScan();
});

function gracefulShutdown(signal) {
  console.log(`\nإيقاف خادم مجلة الكامل (${signal})...`);
  if (autoScanState.timer) {
    clearInterval(autoScanState.timer);
    autoScanState.timer = null;
  }
  server.close(() => {
    db.close();
    process.exit(0);
  });
}

process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
