'use strict';

const express = require('express');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const mime = require('mime-types');
const initSqlJs = require('sql.js');

// ============================================================================
// 1. Runtime & pkg-safe Path Configuration
//    - APP_DIR     : inside pkg snapshot (public/, sql-wasm.wasm)
//    - RUNTIME_DIR : writable folder beside Alkamel-Magazine.exe on Windows
// ============================================================================
const IS_PKG = Boolean(process.pkg);
const APP_DIR = __dirname;
const RUNTIME_DIR = IS_PKG ? path.dirname(process.execPath) : __dirname;

const PUBLIC_DIR = path.join(APP_DIR, 'public');
const SQL_WASM_PATH = path.join(APP_DIR, 'node_modules', 'sql.js', 'dist', 'sql-wasm.wasm');

const DB_PATH = path.resolve(RUNTIME_DIR, 'magazine.db');
const UPLOADS_DIR = path.resolve(RUNTIME_DIR, 'uploads');
const POSTERS_DIR = path.resolve(UPLOADS_DIR, 'posters');
const DEFAULT_LIBRARY_DIR = path.resolve(RUNTIME_DIR, 'library');

function loadEnvFile(envFilePath) {
  try {
    if (!fs.existsSync(envFilePath)) return;
    const raw = fs.readFileSync(envFilePath, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eqIdx = trimmed.indexOf('=');
      if (eqIdx <= 0) continue;
      const key = trimmed.slice(0, eqIdx).trim();
      let val = trimmed.slice(eqIdx + 1).trim();
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1);
      }
      if (!(key in process.env)) {
        process.env[key] = val;
      }
    }
  } catch (err) {
    console.warn('[WARN] Could not parse .env file:', err.message);
  }
}

loadEnvFile(path.join(RUNTIME_DIR, '.env'));

const HOST = '0.0.0.0';
const PORT = Math.max(1, Math.min(65535, Number.parseInt(process.env.PORT || '8080', 10) || 8080));
const NEW_BADGE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000; // 7 days automatic "جديد" badge
const MAX_SCAN_DEPTH = 20;

for (const dir of [UPLOADS_DIR, POSTERS_DIR]) {
  fs.mkdirSync(dir, { recursive: true });
}

// ============================================================================
// 2. Pure-JS sql.js SQLite Adapter (Zero Native .node Addons)
// ============================================================================
class SqlJsAdapter {
  constructor(sqlDb, filePath) {
    this._db = sqlDb;
    this._filePath = filePath;
    this._inTransaction = false;
    this._dirty = false;
  }

  _bindParams(stmt, args) {
    if (!args || args.length === 0) return;
    if (args.length === 1 && args[0] && typeof args[0] === 'object' && !Array.isArray(args[0]) && !Buffer.isBuffer(args[0])) {
      const bound = {};
      for (const [key, value] of Object.entries(args[0])) {
        const paramKey = key.startsWith('@') || key.startsWith(':') || key.startsWith('$') ? key : `@${key}`;
        bound[paramKey] = value === undefined ? null : value;
      }
      stmt.bind(bound);
    } else {
      stmt.bind(args.map((v) => (v === undefined ? null : v)));
    }
  }

  persist(force = false) {
    if (!force && !this._dirty) return;
    const data = this._db.export();
    const buffer = Buffer.from(data);
    const tmpPath = `${this._filePath}.tmp`;
    try {
      fs.writeFileSync(tmpPath, buffer);
      try {
        fs.renameSync(tmpPath, this._filePath);
      } catch (_renameErr) {
        fs.writeFileSync(this._filePath, buffer);
        if (fs.existsSync(tmpPath)) {
          try { fs.unlinkSync(tmpPath); } catch (_e) { /* ignore */ }
        }
      }
      this._dirty = false;
    } catch (err) {
      console.error('[DB ERROR] Failed to persist magazine.db:', err.message);
      throw err;
    }
  }

  exec(sql) {
    this._db.exec(sql);
    this._dirty = true;
    if (!this._inTransaction) {
      this.persist();
    }
  }

  prepare(sql) {
    const adapter = this;
    return {
      get(...args) {
        const stmt = adapter._db.prepare(sql);
        try {
          adapter._bindParams(stmt, args);
          return stmt.step() ? stmt.getAsObject() : undefined;
        } finally {
          stmt.free();
        }
      },
      all(...args) {
        const stmt = adapter._db.prepare(sql);
        try {
          adapter._bindParams(stmt, args);
          const rows = [];
          while (stmt.step()) {
            rows.push(stmt.getAsObject());
          }
          return rows;
        } finally {
          stmt.free();
        }
      },
      run(...args) {
        const stmt = adapter._db.prepare(sql);
        try {
          adapter._bindParams(stmt, args);
          stmt.step();
          const changes = adapter._db.getRowsModified();
          let lastInsertRowid = 0;
          const idStmt = adapter._db.prepare('SELECT last_insert_rowid() AS id');
          try {
            if (idStmt.step()) {
              lastInsertRowid = Number(idStmt.getAsObject().id || 0);
            }
          } finally {
            idStmt.free();
          }
          adapter._dirty = true;
          if (!adapter._inTransaction) {
            adapter.persist();
          }
          return { changes, lastInsertRowid };
        } finally {
          stmt.free();
        }
      }
    };
  }

  transaction(fn) {
    const adapter = this;
    return (...args) => {
      if (adapter._inTransaction) {
        return fn(...args);
      }
      adapter._inTransaction = true;
      adapter._db.exec('BEGIN TRANSACTION');
      try {
        const result = fn(...args);
        adapter._db.exec('COMMIT');
        adapter._inTransaction = false;
        adapter.persist();
        return result;
      } catch (err) {
        try { adapter._db.exec('ROLLBACK'); } catch (_e) { /* ignore */ }
        adapter._inTransaction = false;
        throw err;
      }
    };
  }

  close() {
    try {
      this.persist();
    } catch (_e) { /* ignore */ }
    try {
      this._db.close();
    } catch (_e) { /* ignore */ }
  }
}

let db = null;

async function initDatabase() {
  if (!fs.existsSync(SQL_WASM_PATH)) {
    throw new Error(`sql-wasm.wasm not found at ${SQL_WASM_PATH}`);
  }
  const wasmBinary = fs.readFileSync(SQL_WASM_PATH);
  const SQL = await initSqlJs({ wasmBinary });

  let sqlDb;
  if (fs.existsSync(DB_PATH)) {
    const existingBuffer = fs.readFileSync(DB_PATH);
    sqlDb = new SQL.Database(new Uint8Array(existingBuffer));
  } else {
    sqlDb = new SQL.Database();
  }

  const adapter = new SqlJsAdapter(sqlDb, DB_PATH);
  adapter.exec('PRAGMA foreign_keys = ON;');

  adapter.exec(`
    CREATE TABLE IF NOT EXISTS app_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS library_roots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      root_path TEXT NOT NULL UNIQUE,
      enabled INTEGER NOT NULL DEFAULT 1,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS library_nodes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      root_id INTEGER NOT NULL,
      parent_id INTEGER,
      node_type TEXT NOT NULL,
      name TEXT NOT NULL,
      custom_title TEXT NOT NULL DEFAULT '',
      raw_name TEXT NOT NULL,
      full_path TEXT NOT NULL UNIQUE,
      relative_path TEXT NOT NULL DEFAULT '',
      category_label TEXT NOT NULL DEFAULT '',
      depth INTEGER NOT NULL DEFAULT 0,
      disk_poster_path TEXT NOT NULL DEFAULT '',
      custom_poster_path TEXT NOT NULL DEFAULT '',
      description TEXT NOT NULL DEFAULT '',
      file_size INTEGER NOT NULL DEFAULT 0,
      mime_type TEXT NOT NULL DEFAULT '',
      extension TEXT NOT NULL DEFAULT '',
      child_count INTEGER NOT NULL DEFAULT 0,
      folder_count INTEGER NOT NULL DEFAULT 0,
      file_count INTEGER NOT NULL DEFAULT 0,
      views INTEGER NOT NULL DEFAULT 0,
      disk_mtime_ms INTEGER NOT NULL DEFAULT 0,
      latest_activity_ms INTEGER NOT NULL DEFAULT 0,
      first_seen_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (root_id) REFERENCES library_roots(id) ON DELETE CASCADE,
      FOREIGN KEY (parent_id) REFERENCES library_nodes(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_nodes_parent ON library_nodes(parent_id);
    CREATE INDEX IF NOT EXISTS idx_nodes_root ON library_nodes(root_id);
    CREATE INDEX IF NOT EXISTS idx_nodes_type ON library_nodes(node_type);
    CREATE INDEX IF NOT EXISTS idx_nodes_activity ON library_nodes(latest_activity_ms);
    CREATE INDEX IF NOT EXISTS idx_nodes_views ON library_nodes(views);
    CREATE INDEX IF NOT EXISTS idx_nodes_name ON library_nodes(name);

    CREATE TABLE IF NOT EXISTS live_channels (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT 'بث مباشر',
      stream_url TEXT NOT NULL,
      poster_path TEXT NOT NULL DEFAULT '',
      description TEXT NOT NULL DEFAULT '',
      is_active INTEGER NOT NULL DEFAULT 1,
      views INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);

  adapter.persist(true);
  return adapter;
}

// ============================================================================
// 3. Settings & Security Helpers
// ============================================================================
function getSetting(key, fallback = '') {
  const row = db.prepare('SELECT value FROM app_settings WHERE key = ?').get(key);
  return row ? String(row.value) : fallback;
}

function setSetting(key, value) {
  db.prepare(`
    INSERT INTO app_settings (key, value, updated_at)
    VALUES (?, ?, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')
  `).run(key, String(value));
}

function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return { salt, hash };
}

function verifyPassword(password, salt, expectedHash) {
  try {
    const derived = crypto.scryptSync(String(password), salt, 64);
    const expected = Buffer.from(expectedHash, 'hex');
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  } catch (_err) {
    return false;
  }
}

function ensureAdminPasswordFromEnv() {
  const existingHash = getSetting('admin_password_hash', '');
  const envPass = String(process.env.ADMIN_PASSWORD || '').trim();
  if (!existingHash && envPass.length >= 4) {
    const { salt, hash } = hashPassword(envPass);
    setSetting('admin_password_salt', salt);
    setSetting('admin_password_hash', hash);
  }
}

function isAdminConfigured() {
  return Boolean(getSetting('admin_password_hash', '') && getSetting('admin_password_salt', ''));
}

// In-memory admin sessions (token -> { createdAt, expiresAt })
const adminSessions = new Map();
const SESSION_TTL_MS = 14 * 24 * 60 * 60 * 1000;

function createAdminSession() {
  const token = crypto.randomBytes(32).toString('hex');
  const now = Date.now();
  adminSessions.set(token, { createdAt: now, expiresAt: now + SESSION_TTL_MS });
  return token;
}

function extractAdminToken(req) {
  const authHeader = String(req.headers.authorization || '');
  if (authHeader.toLowerCase().startsWith('bearer ')) {
    return authHeader.slice(7).trim();
  }
  if (req.headers['x-admin-token']) {
    return String(req.headers['x-admin-token']).trim();
  }
  return '';
}

function isValidAdminSession(token) {
  if (!token) return false;
  const session = adminSessions.get(token);
  if (!session) return false;
  if (Date.now() > session.expiresAt) {
    adminSessions.delete(token);
    return false;
  }
  session.expiresAt = Date.now() + SESSION_TTL_MS;
  return true;
}

function requireAdminAuth(req, res, next) {
  if (!isAdminConfigured()) {
    return res.status(403).json({ error: 'ADMIN_NOT_CONFIGURED', message: 'يجب إعداد كلمة مرور المدير أولاً.' });
  }
  const token = extractAdminToken(req);
  if (!isValidAdminSession(token)) {
    return res.status(401).json({ error: 'UNAUTHORIZED', message: 'انتهت جلسة المدير. يرجى تسجيل الدخول مجدداً.' });
  }
  next();
}

// ============================================================================
// 4. LAN IPv4 Detection (Prioritizes Real Physical Wi-Fi / Ethernet Adapters)
// ============================================================================
function scoreLanInterface(ifaceName, address) {
  const name = String(ifaceName || '').toLowerCase();
  if (address.startsWith('169.254.')) return -1000; // APIPA
  let score = 0;

  // Prefer classic LAN subnets
  if (address.startsWith('192.168.')) score += 100;
  else if (address.startsWith('10.')) score += 80;
  else if (/^172\.(1[6-9]|2\d|3[01])\./.test(address)) score += 60;
  else score += 10;

  // Prefer real physical adapters
  if (/(wi-?fi|wlan|ethernet|lan|en0|eth0|wlp)/i.test(name)) score += 45;

  // Penalize virtual adapters (WSL, Hyper-V, VMware, VirtualBox, Docker, VPN)
  if (/(vethernet|wsl|hyper-v|vmware|virtualbox|vbox|docker|tailscale|zerotier|hamachi|loopback|tun|tap|bluetooth|npcap)/i.test(name)) {
    score -= 120;
  }

  return score;
}

function getLanAddresses() {
  const interfaces = os.networkInterfaces();
  const list = [];
  for (const [name, entries] of Object.entries(interfaces)) {
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      const isIPv4 = entry.family === 'IPv4' || entry.family === 4;
      if (!isIPv4 || entry.internal) continue;
      if (!entry.address || entry.address.startsWith('169.254.')) continue;
      list.push({
        interface: name,
        address: entry.address,
        url: `http://${entry.address}:${PORT}`,
        adminUrl: `http://${entry.address}:${PORT}/admin.html`,
        score: scoreLanInterface(name, entry.address)
      });
    }
  }
  list.sort((a, b) => b.score - a.score || a.address.localeCompare(b.address));
  return list.map(({ interface: iface, address, url, adminUrl }) => ({
    interface: iface,
    address,
    url,
    adminUrl
  }));
}

// ============================================================================
// 5. File Classification, Path Security & Poster Auto-Discovery
// ============================================================================
const VIDEO_EXTENSIONS = new Set([
  '.mp4', '.mkv', '.avi', '.mov', '.webm', '.m4v', '.ts', '.m2ts', '.flv', '.wmv', '.mpg', '.mpeg', '.3gp'
]);
const AUDIO_EXTENSIONS = new Set([
  '.mp3', '.wav', '.flac', '.aac', '.m4a', '.ogg', '.opus', '.wma'
]);
const ARTICLE_EXTENSIONS = new Set([
  '.txt', '.md'
]);
const DOWNLOAD_EXTENSIONS = new Set([
  '.apk', '.xapk', '.zip', '.rar', '.7z', '.tar', '.gz', '.iso', '.exe', '.msi',
  '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.epub', '.bin', '.dmg', '.obb', '.ipa'
]);
const IMAGE_EXTENSIONS = new Set([
  '.jpg', '.jpeg', '.png', '.webp', '.gif'
]);

const FOLDER_POSTER_CANDIDATES = [
  'poster.jpg', 'poster.jpeg', 'poster.png', 'poster.webp',
  'cover.jpg', 'cover.jpeg', 'cover.png', 'cover.webp',
  'folder.jpg', 'folder.jpeg', 'folder.png', 'folder.webp',
  'thumb.jpg', 'thumb.png', 'thumb.webp'
];
const FOLDER_POSTER_SET = new Set(FOLDER_POSTER_CANDIDATES);

const IGNORED_NAMES = new Set([
  'desktop.ini', 'thumbs.db', '.ds_store', 'ehthumbs.db', '$recycle.bin',
  'system volume information', 'pagefile.sys', 'hiberfil.sys'
]);
const IGNORED_EXTENSIONS = new Set([
  '.part', '.crdownload', '.tmp', '.temp', '.bak', '.db', '.db-journal', '.db-wal',
  '.nfo', '.srt', '.vtt', '.ass', '.ssa', '.sub', '.idx', '.lnk', '.url', '.ini', '.log'
]);

const CUSTOM_MIME_MAP = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.ts': 'video/mp2t',
  '.m2ts': 'video/mp2t',
  '.flv': 'video/x-flv',
  '.wmv': 'video/x-ms-wmv',
  '.3gp': 'video/3gpp',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.wav': 'audio/wav',
  '.flac': 'audio/flac',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/opus',
  '.apk': 'application/vnd.android.package-archive',
  '.xapk': 'application/octet-stream',
  '.zip': 'application/zip',
  '.rar': 'application/vnd.rar',
  '.7z': 'application/x-7z-compressed',
  '.iso': 'application/x-iso9660-image',
  '.exe': 'application/vnd.microsoft.portable-executable',
  '.msi': 'application/x-msi',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8'
};

function getMimeType(filePath) {
  const ext = path.extname(filePath || '').toLowerCase();
  if (CUSTOM_MIME_MAP[ext]) return CUSTOM_MIME_MAP[ext];
  return mime.lookup(ext) || 'application/octet-stream';
}

function classifyFileExtension(ext) {
  const lower = String(ext || '').toLowerCase();
  if (VIDEO_EXTENSIONS.has(lower)) return 'video';
  if (AUDIO_EXTENSIONS.has(lower)) return 'audio';
  if (ARTICLE_EXTENSIONS.has(lower)) return 'article';
  if (DOWNLOAD_EXTENSIONS.has(lower)) return 'download';
  return null;
}

function normalizeDiskPath(inputPath) {
  let raw = String(inputPath || '').trim();
  if (!raw) return '';
  if ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))) {
    raw = raw.slice(1, -1).trim();
  }
  const resolved = path.resolve(raw);
  // Keep drive root like C:\ intact; strip trailing slash otherwise
  if (resolved.length > 3 && (resolved.endsWith('\\') || resolved.endsWith('/'))) {
    return resolved.slice(0, -1);
  }
  return resolved;
}

function isBlockedSystemPath(resolvedPath) {
  const lower = resolvedPath.replace(/\\/g, '/').toLowerCase();
  const winBlocked = [
    /^[a-z]:\/windows(\/|$)/i,
    /^[a-z]:\/program files(\s*\(x86\))?(\/|$)/i,
    /^[a-z]:\/programdata(\/|$)/i,
    /^[a-z]:\/\$recycle\.bin(\/|$)/i,
    /^[a-z]:\/system volume information(\/|$)/i
  ];
  if (winBlocked.some((re) => re.test(lower))) return true;

  const unixBlocked = ['/etc', '/proc', '/sys', '/dev', '/root', '/boot', '/bin', '/sbin', '/usr/bin', '/usr/sbin'];
  for (const blocked of unixBlocked) {
    if (lower === blocked || lower.startsWith(`${blocked}/`)) return true;
  }
  return false;
}

function isWithinAllowedEnvRoots(resolvedPath) {
  const envRootsRaw = String(process.env.ALLOWED_MEDIA_ROOTS || '').trim();
  if (!envRootsRaw) return true;
  const roots = envRootsRaw.split(',').map((s) => normalizeDiskPath(s)).filter(Boolean);
  if (roots.length === 0) return true;

  const targetNorm = resolvedPath.toLowerCase();
  return roots.some((root) => {
    const rootNorm = root.toLowerCase();
    const sep = rootNorm.endsWith(path.sep) ? '' : path.sep;
    return targetNorm === rootNorm || targetNorm.startsWith(rootNorm + sep);
  });
}

function isPathInsideAnyConfiguredRoot(targetPath) {
  const normalizedTarget = normalizeDiskPath(targetPath);
  if (!normalizedTarget || isBlockedSystemPath(normalizedTarget)) return false;

  const roots = db.prepare('SELECT root_path FROM library_roots WHERE enabled = 1').all();
  const targetCmp = process.platform === 'win32' ? normalizedTarget.toLowerCase() : normalizedTarget;

  for (const r of roots) {
    const rootNorm = normalizeDiskPath(r.root_path);
    const rootCmp = process.platform === 'win32' ? rootNorm.toLowerCase() : rootNorm;
    const sep = rootCmp.endsWith(path.sep) ? '' : path.sep;
    if (targetCmp === rootCmp || targetCmp.startsWith(rootCmp + sep)) {
      return true;
    }
  }
  return false;
}

function cleanDisplayTitle(rawName, isFolder = false) {
  let title = String(rawName || '').trim();
  if (!isFolder) {
    const ext = path.extname(title);
    if (ext && ext.length <= 8) {
      title = title.slice(0, -ext.length);
    }
  }
  // Replace underscores / multiple dots (keep Arabic & normal punctuation intact)
  title = title.replace(/[_]+/g, ' ');
  title = title.replace(/(?<=\S)\.(?=\S)/g, ' ');
  title = title.replace(/\s{2,}/g, ' ').trim();
  return title || rawName;
}

function formatFileSize(bytes) {
  const size = Number(bytes || 0);
  if (!Number.isFinite(size) || size <= 0) return '';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let idx = 0;
  let val = size;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return `${val >= 100 || idx === 0 ? Math.round(val) : val.toFixed(1)} ${units[idx]}`;
}

function naturalCompare(a, b) {
  return String(a || '').localeCompare(String(b || ''), ['ar', 'en'], {
    numeric: true,
    sensitivity: 'base'
  });
}

function parseIsoMs(isoStr) {
  if (!isoStr) return 0;
  const normalized = isoStr.includes('T') ? isoStr : `${isoStr.replace(' ', 'T')}Z`;
  const parsed = Date.parse(normalized);
  return Number.isFinite(parsed) ? parsed : 0;
}

function isNodeNew(node) {
  const now = Date.now();
  const activityMs = Math.max(
    Number(node.latest_activity_ms || 0),
    Number(node.disk_mtime_ms || 0),
    parseIsoMs(node.first_seen_at)
  );
  if (!activityMs) return false;
  return (now - activityMs) <= NEW_BADGE_WINDOW_MS;
}

// ============================================================================
// 6. Recursive Nested Disk Library Indexer
// ============================================================================
const scanRuntime = {
  inProgress: false,
  lastRunAt: null,
  lastSummary: null,
  timer: null
};

function findFolderPosterFile(entries, dirPath) {
  const lowerMap = new Map();
  for (const entry of entries) {
    if (entry.isFile()) {
      lowerMap.set(entry.name.toLowerCase(), entry.name);
    }
  }
  for (const candidate of FOLDER_POSTER_CANDIDATES) {
    if (lowerMap.has(candidate)) {
      return path.join(dirPath, lowerMap.get(candidate));
    }
  }
  return '';
}

function shouldIgnoreEntry(name) {
  const lower = String(name || '').toLowerCase();
  if (!lower || lower.startsWith('.') || lower.startsWith('~$')) return true;
  if (IGNORED_NAMES.has(lower)) return true;
  return false;
}

function reindexLibrary(reason = 'manual') {
  if (scanRuntime.inProgress) {
    return { skipped: true, message: 'عملية فحص الفهرس قيد التنفيذ حالياً.' };
  }

  scanRuntime.inProgress = true;
  const startedAt = Date.now();

  const summary = {
    reason,
    startedAt: new Date(startedAt).toISOString(),
    rootsScanned: 0,
    foldersIndexed: 0,
    filesIndexed: 0,
    addedCount: 0,
    updatedCount: 0,
    removedCount: 0,
    errors: []
  };

  try {
    const roots = db.prepare('SELECT * FROM library_roots WHERE enabled = 1 ORDER BY sort_order ASC, id ASC').all();

    const getExistingByPath = db.prepare('SELECT * FROM library_nodes WHERE full_path = ?');
    const insertNodeStmt = db.prepare(`
      INSERT INTO library_nodes (
        root_id, parent_id, node_type, name, custom_title, raw_name, full_path,
        relative_path, category_label, depth, disk_poster_path, custom_poster_path,
        description, file_size, mime_type, extension, child_count, folder_count,
        file_count, views, disk_mtime_ms, latest_activity_ms, first_seen_at, updated_at
      ) VALUES (
        @root_id, @parent_id, @node_type, @name, '', @raw_name, @full_path,
        @relative_path, @category_label, @depth, @disk_poster_path, '',
        '', @file_size, @mime_type, @extension, 0, 0,
        0, 0, @disk_mtime_ms, @latest_activity_ms, datetime('now'), datetime('now')
      )
    `);
    const updateNodeStmt = db.prepare(`
      UPDATE library_nodes SET
        root_id = @root_id,
        parent_id = @parent_id,
        node_type = @node_type,
        name = @name,
        raw_name = @raw_name,
        relative_path = @relative_path,
        category_label = @category_label,
        depth = @depth,
        disk_poster_path = @disk_poster_path,
        file_size = @file_size,
        mime_type = @mime_type,
        extension = @extension,
        disk_mtime_ms = @disk_mtime_ms,
        updated_at = datetime('now')
      WHERE id = @id
    `);
    const updateFolderStatsStmt = db.prepare(`
      UPDATE library_nodes SET
        child_count = @child_count,
        folder_count = @folder_count,
        file_count = @file_count,
        latest_activity_ms = @latest_activity_ms
      WHERE id = @id
    `);

    const runInTx = db.transaction(() => {
      for (const root of roots) {
        const rootDir = normalizeDiskPath(root.root_path);
        if (!rootDir || !fs.existsSync(rootDir)) {
          summary.errors.push(`المجلد غير موجود على القرص: ${root.root_path}`);
          continue;
        }
        let rootStat;
        try {
          rootStat = fs.statSync(rootDir);
        } catch (err) {
          summary.errors.push(`تعذر قراءة المجلد ${root.root_path}: ${err.message}`);
          continue;
        }
        if (!rootStat.isDirectory()) {
          summary.errors.push(`المسار ليس مجلداً: ${root.root_path}`);
          continue;
        }

        summary.rootsScanned += 1;
        const seenPaths = new Set();

        function upsertNode(payload) {
          seenPaths.add(payload.full_path);
          const existing = getExistingByPath.get(payload.full_path);
          if (existing) {
            updateNodeStmt.run({ ...payload, id: existing.id });
            summary.updatedCount += 1;
            const existingFirstSeenMs = parseIsoMs(existing.first_seen_at);
            return {
              id: existing.id,
              activityMs: Math.max(payload.disk_mtime_ms, existingFirstSeenMs)
            };
          }
          const inserted = insertNodeStmt.run(payload);
          summary.addedCount += 1;
          return {
            id: inserted.lastInsertRowid,
            activityMs: Math.max(payload.disk_mtime_ms, Date.now())
          };
        }

        // Recursively scan a directory; returns { childCount, folderCount, fileCount, latestActivityMs }
        function scanDirectory(dirPath, parentNodeId, depth, relPrefix, topCategory) {
          if (depth > MAX_SCAN_DEPTH) {
            return { childCount: 0, folderCount: 0, fileCount: 0, latestActivityMs: 0 };
          }

          let entries;
          try {
            entries = fs.readdirSync(dirPath, { withFileTypes: true });
          } catch (err) {
            summary.errors.push(`تعذر فتح المجلد ${dirPath}: ${err.message}`);
            return { childCount: 0, folderCount: 0, fileCount: 0, latestActivityMs: 0 };
          }

          // Build map of image files in this folder to match sidecar posters (movie.mp4 -> movie.jpg)
          const sidecarImages = new Map();
          for (const entry of entries) {
            if (!entry.isFile()) continue;
            const lower = entry.name.toLowerCase();
            const ext = path.extname(lower);
            if (IMAGE_EXTENSIONS.has(ext) && !FOLDER_POSTER_SET.has(lower)) {
              const base = lower.slice(0, -ext.length);
              if (!sidecarImages.has(base)) {
                sidecarImages.set(base, path.join(dirPath, entry.name));
              }
            }
          }

          let folderCount = 0;
          let fileCount = 0;
          let maxActivityMs = 0;

          // First process subfolders
          for (const entry of entries) {
            if (entry.isSymbolicLink()) continue;
            if (shouldIgnoreEntry(entry.name)) continue;

            const entryFullPath = normalizeDiskPath(path.join(dirPath, entry.name));
            const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;

            if (entry.isDirectory()) {
              let subEntries = [];
              try {
                subEntries = fs.readdirSync(entryFullPath, { withFileTypes: true });
              } catch (_e) {
                subEntries = [];
              }
              let statMtime = Date.now();
              try {
                statMtime = Math.round(fs.statSync(entryFullPath).mtimeMs || 0);
              } catch (_e) { /* ignore */ }

              const folderPoster = findFolderPosterFile(subEntries, entryFullPath);
              const cleanName = cleanDisplayTitle(entry.name, true);
              const categoryForThis = topCategory || cleanName;

              const nodeInfo = upsertNode({
                root_id: root.id,
                parent_id: parentNodeId,
                node_type: 'folder',
                name: cleanName,
                raw_name: entry.name,
                full_path: entryFullPath,
                relative_path: relPath,
                category_label: topCategory || root.name || 'المكتبة',
                depth,
                disk_poster_path: folderPoster,
                file_size: 0,
                mime_type: 'inode/directory',
                extension: '',
                disk_mtime_ms: statMtime,
                latest_activity_ms: statMtime
              });

              summary.foldersIndexed += 1;
              folderCount += 1;

              const childStats = scanDirectory(
                entryFullPath,
                nodeInfo.id,
                depth + 1,
                relPath,
                categoryForThis
              );

              const folderLatestMs = Math.max(nodeInfo.activityMs, childStats.latestActivityMs);
              updateFolderStatsStmt.run({
                id: nodeInfo.id,
                child_count: childStats.childCount,
                folder_count: childStats.folderCount,
                file_count: childStats.fileCount,
                latest_activity_ms: folderLatestMs
              });

              if (folderLatestMs > maxActivityMs) {
                maxActivityMs = folderLatestMs;
              }
            }
          }

          // Second process files (skip cover/poster images and sidecar images matched to media)
          const matchedSidecars = new Set();
          for (const entry of entries) {
            if (!entry.isFile() || entry.isSymbolicLink()) continue;
            if (shouldIgnoreEntry(entry.name)) continue;
            const lowerName = entry.name.toLowerCase();
            if (FOLDER_POSTER_SET.has(lowerName)) continue;

            const ext = path.extname(lowerName);
            if (IGNORED_EXTENSIONS.has(ext)) continue;

            const nodeType = classifyFileExtension(ext);
            if (!nodeType) continue;

            const baseLower = lowerName.slice(0, -ext.length);
            const sidecarPoster = sidecarImages.get(baseLower) || '';
            if (sidecarPoster) matchedSidecars.add(sidecarPoster);

            const entryFullPath = normalizeDiskPath(path.join(dirPath, entry.name));
            const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;

            let fileSize = 0;
            let mtimeMs = Date.now();
            try {
              const st = fs.statSync(entryFullPath);
              fileSize = Number(st.size || 0);
              mtimeMs = Math.round(st.mtimeMs || 0);
            } catch (_e) { /* ignore */ }

            const cleanName = cleanDisplayTitle(entry.name, false);
            const nodeInfo = upsertNode({
              root_id: root.id,
              parent_id: parentNodeId,
              node_type: nodeType,
              name: cleanName,
              raw_name: entry.name,
              full_path: entryFullPath,
              relative_path: relPath,
              category_label: topCategory || root.name || 'المكتبة',
              depth,
              disk_poster_path: sidecarPoster,
              file_size: fileSize,
              mime_type: getMimeType(entryFullPath),
              extension: ext,
              disk_mtime_ms: mtimeMs,
              latest_activity_ms: mtimeMs
            });

            // Keep file latest_activity_ms synced
            updateFolderStatsStmt.run({
              id: nodeInfo.id,
              child_count: 0,
              folder_count: 0,
              file_count: 0,
              latest_activity_ms: nodeInfo.activityMs
            });

            summary.filesIndexed += 1;
            fileCount += 1;
            if (nodeInfo.activityMs > maxActivityMs) {
              maxActivityMs = nodeInfo.activityMs;
            }
          }

          return {
            childCount: folderCount + fileCount,
            folderCount,
            fileCount,
            latestActivityMs: maxActivityMs
          };
        }

        // Create/update the root folder node itself (parent_id = NULL, depth = 0)
        let rootEntries = [];
        try {
          rootEntries = fs.readdirSync(rootDir, { withFileTypes: true });
        } catch (_e) {
          rootEntries = [];
        }
        const rootPoster = findFolderPosterFile(rootEntries, rootDir);
        const rootNodeInfo = upsertNode({
          root_id: root.id,
          parent_id: null,
          node_type: 'folder',
          name: root.name,
          raw_name: path.basename(rootDir) || root.name,
          full_path: rootDir,
          relative_path: '',
          category_label: root.name,
          depth: 0,
          disk_poster_path: rootPoster,
          file_size: 0,
          mime_type: 'inode/directory',
          extension: '',
          disk_mtime_ms: Math.round(rootStat.mtimeMs || 0),
          latest_activity_ms: Math.round(rootStat.mtimeMs || 0)
        });

        const rootChildStats = scanDirectory(rootDir, rootNodeInfo.id, 1, '', '');
        const rootLatestMs = Math.max(rootNodeInfo.activityMs, rootChildStats.latestActivityMs);
        updateFolderStatsStmt.run({
          id: rootNodeInfo.id,
          child_count: rootChildStats.childCount,
          folder_count: rootChildStats.folderCount,
          file_count: rootChildStats.fileCount,
          latest_activity_ms: rootLatestMs
        });

        // Remove nodes for files/folders that no longer exist on disk under this root
        const existingRootNodes = db
          .prepare('SELECT id, full_path FROM library_nodes WHERE root_id = ?')
          .all(root.id);
        const deleteStmt = db.prepare('DELETE FROM library_nodes WHERE id = ?');
        for (const row of existingRootNodes) {
          if (!seenPaths.has(row.full_path)) {
            deleteStmt.run(row.id);
            summary.removedCount += 1;
          }
        }
      }
    });

    runInTx();

    summary.durationMs = Date.now() - startedAt;
    summary.finishedAt = new Date().toISOString();
    scanRuntime.lastRunAt = summary.finishedAt;
    scanRuntime.lastSummary = summary;
    setSetting('last_reindex_summary', JSON.stringify(summary));

    return summary;
  } finally {
    scanRuntime.inProgress = false;
  }
}

function configurePeriodicReindex(intervalMinutes) {
  if (scanRuntime.timer) {
    clearInterval(scanRuntime.timer);
    scanRuntime.timer = null;
  }
  const mins = Math.max(0, Number.parseInt(intervalMinutes || '0', 10) || 0);
  if (mins > 0) {
    scanRuntime.timer = setInterval(() => {
      try {
        reindexLibrary('scheduled');
      } catch (err) {
        console.error('[AUTO-SCAN ERROR]', err.message);
      }
    }, mins * 60 * 1000);
    if (typeof scanRuntime.timer.unref === 'function') {
      scanRuntime.timer.unref();
    }
  }
}

// ============================================================================
// 7. Initial Root Bootstrapping (Only if No Roots Configured Yet)
// ============================================================================
function bootstrapInitialLibrary() {
  const existingRoots = db.prepare('SELECT COUNT(*) AS cnt FROM library_roots').get();
  if (existingRoots && existingRoots.cnt > 0) return;

  const envRoots = String(process.env.LIBRARY_ROOTS || '').trim();
  const insertRoot = db.prepare(
    'INSERT OR IGNORE INTO library_roots (name, root_path, enabled, sort_order) VALUES (?, ?, 1, ?)'
  );

  if (envRoots) {
    const parts = envRoots.split(';').map((s) => s.trim()).filter(Boolean);
    let idx = 0;
    for (const part of parts) {
      let name = '';
      let rootPath = '';
      if (part.includes('|')) {
        const [a, b] = part.split('|');
        name = a.trim();
        rootPath = normalizeDiskPath(b);
      } else {
        rootPath = normalizeDiskPath(part);
        name = path.basename(rootPath) || 'المكتبة الرئيسية';
      }
      if (rootPath && !isBlockedSystemPath(rootPath)) {
        insertRoot.run(name || 'المكتبة الرئيسية', rootPath, idx++);
      }
    }
  }

  const afterEnv = db.prepare('SELECT COUNT(*) AS cnt FROM library_roots').get();
  if (afterEnv && afterEnv.cnt > 0) return;

  // Create ready-to-use default hierarchical library beside Alkamel-Magazine.exe
  const starterFolders = [
    path.join(DEFAULT_LIBRARY_DIR, 'مسلسلات', 'مسلسلات عربية', 'رمضانية 2026'),
    path.join(DEFAULT_LIBRARY_DIR, 'مسلسلات', 'مسلسلات أجنبية'),
    path.join(DEFAULT_LIBRARY_DIR, 'أفلام', 'أفلام عربية'),
    path.join(DEFAULT_LIBRARY_DIR, 'أفلام', 'أفلام أجنبية'),
    path.join(DEFAULT_LIBRARY_DIR, 'رياضة ومباريات'),
    path.join(DEFAULT_LIBRARY_DIR, 'برامج وألعاب', 'تطبيقات أندرويد'),
    path.join(DEFAULT_LIBRARY_DIR, 'برامج وألعاب', 'برامج ويندوز'),
    path.join(DEFAULT_LIBRARY_DIR, 'صوتيات وإسلاميات'),
    path.join(DEFAULT_LIBRARY_DIR, 'مقالات وتقارير')
  ];

  for (const dir of starterFolders) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const welcomeArticlePath = path.join(DEFAULT_LIBRARY_DIR, 'مقالات وتقارير', 'دليل تشغيل مكتبة مجلة الكامل.txt');
  if (!fs.existsSync(welcomeArticlePath)) {
    fs.writeFileSync(
      welcomeArticlePath,
      [
        'مرحباً بكم في مكتبة مجلة الكامل المحلية!',
        '',
        'يعمل هذا السيرفر بنظام المجلدات الهرمي المباشر من قرص Windows.',
        'يمكنك الدخول إلى لوحة التحكم (/admin.html) وإضافة مجلد مكتبتك الرئيسي على القرص مثل D:\\Alkamel-Library أو عدة مجلدات رئيسية، وسيقوم الخادم بفهرسة جميع المجلدات الفرعية والملفات تلقائياً إلى أي عمق.',
        '',
        'نصائح سريعة للتنظيم:',
        '1. ضع صورة باسم poster.jpg أو poster.png أو cover.jpg داخل أي مجلد ليعتمدها السيرفر تلقائياً كغلاف لذلك المجلد.',
        '2. يمكنك أيضاً رفع أو تغيير بوستر أي مجلد أو ملف مباشرة من لوحة التحكم دون تعديل ملفاتك الأصلية.',
        '3. أي مجلد أو ملف جديد يضاف خلال آخر 7 أيام يحصل تلقائياً على شارة "جديد" الخضراء.',
        '4. لمشاهدة الفيديوهات بسلاسة على أندرويد، تتوفر أزرار الفتح المباشر في VLC و MX Player بجانب المشغل المدمج.'
      ].join('\n'),
      'utf8'
    );
  }

  insertRoot.run('المكتبة الرئيسية', DEFAULT_LIBRARY_DIR, 0);
}

// ============================================================================
// 8. Serialization & Breadcrumb Helpers
// ============================================================================
function getEffectiveDisplayName(node) {
  return String(node.custom_title || '').trim() || String(node.name || node.raw_name || '');
}

function getNodePosterInfo(node, parentNode = null) {
  if (node.custom_poster_path) {
    const safeFile = path.basename(node.custom_poster_path);
    if (fs.existsSync(path.join(POSTERS_DIR, safeFile))) {
      return {
        hasPoster: true,
        posterUrl: `/uploads/posters/${encodeURIComponent(safeFile)}`,
        posterSource: 'custom'
      };
    }
  }
  if (node.disk_poster_path && fs.existsSync(node.disk_poster_path)) {
    return {
      hasPoster: true,
      posterUrl: `/api/node-poster/${node.id}?v=${node.disk_mtime_ms || 1}`,
      posterSource: 'disk'
    };
  }
  // For files without own poster, gracefully inherit parent folder poster if available
  if (node.node_type !== 'folder' && parentNode) {
    if (parentNode.custom_poster_path) {
      const safeFile = path.basename(parentNode.custom_poster_path);
      if (fs.existsSync(path.join(POSTERS_DIR, safeFile))) {
        return {
          hasPoster: true,
          posterUrl: `/uploads/posters/${encodeURIComponent(safeFile)}`,
          posterSource: 'inherited'
        };
      }
    }
    if (parentNode.disk_poster_path && fs.existsSync(parentNode.disk_poster_path)) {
      return {
        hasPoster: true,
        posterUrl: `/api/node-poster/${parentNode.id}?v=${parentNode.disk_mtime_ms || 1}`,
        posterSource: 'inherited'
      };
    }
  }
  return { hasPoster: false, posterUrl: '', posterSource: 'default' };
}

function getBadgeLabel(nodeType) {
  switch (nodeType) {
    case 'folder': return 'مجلد';
    case 'video': return 'فيديو';
    case 'audio': return 'صوت';
    case 'article': return 'مقال';
    default: return 'تحميل';
  }
}

function serializeNode(node, parentNode = null) {
  const poster = getNodePosterInfo(node, parentNode);
  const displayName = getEffectiveDisplayName(node);
  const isFolder = node.node_type === 'folder';

  return {
    id: node.id,
    rootId: node.root_id,
    parentId: node.parent_id,
    nodeType: node.node_type,
    badgeLabel: getBadgeLabel(node.node_type),
    name: displayName,
    rawName: node.raw_name,
    customTitle: node.custom_title || '',
    categoryLabel: node.category_label || 'المكتبة',
    relativePath: node.relative_path || '',
    depth: Number(node.depth || 0),
    description: node.description || '',
    posterUrl: poster.posterUrl,
    hasPoster: poster.hasPoster,
    posterSource: poster.posterSource,
    isNew: isNodeNew(node),
    views: Number(node.views || 0),
    childCount: Number(node.child_count || 0),
    folderCount: Number(node.folder_count || 0),
    fileCount: Number(node.file_count || 0),
    fileSize: Number(node.file_size || 0),
    fileSizeFormatted: formatFileSize(node.file_size),
    extension: node.extension || '',
    mimeType: node.mime_type || '',
    latestActivityMs: Number(node.latest_activity_ms || node.disk_mtime_ms || 0),
    streamUrl: !isFolder && (node.node_type === 'video' || node.node_type === 'audio')
      ? `/stream/node/${node.id}`
      : null,
    downloadUrl: !isFolder ? `/download/node/${node.id}` : null,
    articleUrl: node.node_type === 'article' ? `/api/library/article/${node.id}` : null
  };
}

function getEnabledRootNodes() {
  return db.prepare(`
    SELECT n.*, r.sort_order AS root_sort_order
    FROM library_nodes n
    INNER JOIN library_roots r ON r.id = n.root_id
    WHERE r.enabled = 1 AND n.parent_id IS NULL
    ORDER BY r.sort_order ASC, r.id ASC
  `).all();
}

function buildBreadcrumbsForNode(node, singleRootMode) {
  const chain = [];
  let cursor = node;
  let guard = 0;
  const getById = db.prepare('SELECT * FROM library_nodes WHERE id = ?');

  while (cursor && guard < 30) {
    chain.push(cursor);
    if (cursor.parent_id == null) break;
    cursor = getById.get(cursor.parent_id);
    guard += 1;
  }
  chain.reverse();

  // Always start with virtual root "المكتبة"
  const crumbs = [{ id: null, name: 'المكتبة' }];
  for (let i = 0; i < chain.length; i += 1) {
    const item = chain[i];
    // In single-root mode, omit the top wrapper node since "المكتبة" already represents it
    if (singleRootMode && i === 0 && item.parent_id == null) {
      continue;
    }
    crumbs.push({
      id: item.id,
      name: getEffectiveDisplayName(item)
    });
  }
  return crumbs;
}

function sortNodes(rows, sortMode = 'default') {
  const list = [...rows];
  if (sortMode === 'newest') {
    list.sort((a, b) => {
      const diff = Number(b.latest_activity_ms || 0) - Number(a.latest_activity_ms || 0);
      if (diff !== 0) return diff;
      if (a.node_type === 'folder' && b.node_type !== 'folder') return -1;
      if (a.node_type !== 'folder' && b.node_type === 'folder') return 1;
      return naturalCompare(getEffectiveDisplayName(a), getEffectiveDisplayName(b));
    });
    return list;
  }
  if (sortMode === 'most_viewed') {
    list.sort((a, b) => {
      const diff = Number(b.views || 0) - Number(a.views || 0);
      if (diff !== 0) return diff;
      return Number(b.latest_activity_ms || 0) - Number(a.latest_activity_ms || 0);
    });
    return list;
  }
  // Default: folders first, then files, both naturally sorted (handles Episode 2 before Episode 10)
  list.sort((a, b) => {
    const aFolder = a.node_type === 'folder' ? 0 : 1;
    const bFolder = b.node_type === 'folder' ? 0 : 1;
    if (aFolder !== bFolder) return aFolder - bFolder;
    return naturalCompare(getEffectiveDisplayName(a), getEffectiveDisplayName(b));
  });
  return list;
}

function saveBase64PosterToDisk(dataUrl, prefix = 'poster') {
  const raw = String(dataUrl || '').trim();
  const match = raw.match(/^data:image\/(png|jpeg|jpg|webp|gif);base64,([A-Za-z0-9+/=\s]+)$/i);
  if (!match) {
    throw new Error('صيغة صورة البوستر غير مدعومة (استخدم JPG أو PNG أو WEBP).');
  }
  const extRaw = match[1].toLowerCase();
  const ext = extRaw === 'jpeg' ? 'jpg' : extRaw;
  const buffer = Buffer.from(match[2].replace(/\s+/g, ''), 'base64');
  if (buffer.length > 6 * 1024 * 1024) {
    throw new Error('حجم صورة البوستر كبير جداً (الحد الأقصى 6 ميجابايت).');
  }
  const safePrefix = String(prefix || 'poster').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 20) || 'poster';
  const fileName = `${safePrefix}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}.${ext}`;
  fs.writeFileSync(path.join(POSTERS_DIR, fileName), buffer);
  return fileName;
}

function removeUploadedPosterIfExists(fileName) {
  if (!fileName) return;
  const safe = path.basename(fileName);
  const full = path.join(POSTERS_DIR, safe);
  if (fs.existsSync(full)) {
    try { fs.unlinkSync(full); } catch (_e) { /* ignore */ }
  }
}

// ============================================================================
// 9. Express Application & Middleware
// ============================================================================
const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

// Serve uploaded custom posters from writable RUNTIME_DIR/uploads/posters
app.use('/uploads/posters', express.static(POSTERS_DIR, { maxAge: '7d' }));
app.use('/posters', express.static(POSTERS_DIR, { maxAge: '7d' }));

// Serve frontend static assets from APP_DIR/public (bundled inside pkg EXE)
app.use(express.static(PUBLIC_DIR, { index: 'index.html' }));

// ============================================================================
// 10. Public Library APIs
// ============================================================================
app.get('/api/server-info', (_req, res) => {
  const lanAddresses = getLanAddresses();
  const primaryLanUrl = lanAddresses[0] ? lanAddresses[0].url : `http://localhost:${PORT}`;
  const totals = db.prepare(`
    SELECT
      SUM(CASE WHEN node_type = 'folder' AND parent_id IS NOT NULL THEN 1 ELSE 0 END) AS folders,
      SUM(CASE WHEN node_type != 'folder' THEN 1 ELSE 0 END) AS files,
      COALESCE(SUM(views), 0) AS totalViews
    FROM library_nodes
  `).get();
  const liveCount = db.prepare('SELECT COUNT(*) AS cnt FROM live_channels WHERE is_active = 1').get();

  res.json({
    appName: 'مجلة الكامل',
    port: PORT,
    isPkg: IS_PKG,
    primaryLanUrl,
    lanAddresses,
    runtimeDir: RUNTIME_DIR,
    dbPath: DB_PATH,
    postersDir: POSTERS_DIR,
    stats: {
      folders: Number(totals?.folders || 0),
      files: Number(totals?.files || 0),
      totalViews: Number(totals?.totalViews || 0),
      liveChannels: Number(liveCount?.cnt || 0)
    },
    lastScan: scanRuntime.lastSummary
  });
});

app.get('/api/library/sections', (_req, res) => {
  const rootNodes = getEnabledRootNodes();
  const singleRootMode = rootNodes.length === 1;
  let sectionRows = [];

  if (singleRootMode) {
    sectionRows = db.prepare(`
      SELECT * FROM library_nodes
      WHERE parent_id = ? AND node_type = 'folder'
    `).all(rootNodes[0].id);
    sectionRows = sortNodes(sectionRows, 'default');
  } else {
    sectionRows = rootNodes;
  }

  res.json({
    singleRootMode,
    sections: sectionRows.map((row) => serializeNode(row))
  });
});

app.get('/api/library/browse', (req, res) => {
  const rawFolderId = String(req.query.folderId || '').trim();
  const sortMode = ['default', 'newest', 'most_viewed'].includes(String(req.query.sort || ''))
    ? String(req.query.sort)
    : 'default';
  const queryText = String(req.query.q || '').trim();

  const rootNodes = getEnabledRootNodes();
  const singleRootMode = rootNodes.length === 1;

  // Global Instant Search across the entire nested library
  if (queryText) {
    const likePattern = `%${queryText}%`;
    const matched = db.prepare(`
      SELECT n.*
      FROM library_nodes n
      INNER JOIN library_roots r ON r.id = n.root_id
      WHERE r.enabled = 1
        AND NOT (n.parent_id IS NULL AND @singleRoot = 1)
        AND (
          n.name LIKE @q
          OR n.custom_title LIKE @q
          OR n.raw_name LIKE @q
          OR n.category_label LIKE @q
          OR n.relative_path LIKE @q
          OR n.description LIKE @q
        )
      LIMIT 250
    `).all({ q: likePattern, singleRoot: singleRootMode ? 1 : 0 });

    const sorted = sortNodes(matched, sortMode);
    const parentCache = new Map();
    const getParent = (pid) => {
      if (!pid) return null;
      if (!parentCache.has(pid)) {
        parentCache.set(pid, db.prepare('SELECT * FROM library_nodes WHERE id = ?').get(pid) || null);
      }
      return parentCache.get(pid);
    };

    const items = sorted.map((row) => serializeNode(row, getParent(row.parent_id)));
    const folders = items.filter((i) => i.nodeType === 'folder').length;
    const files = items.length - folders;

    return res.json({
      mode: 'search',
      query: queryText,
      sort: sortMode,
      singleRootMode,
      currentFolder: null,
      breadcrumbs: [
        { id: null, name: 'المكتبة' },
        { id: null, name: `نتائج البحث: ${queryText}` }
      ],
      counts: { total: items.length, folders, files },
      items
    });
  }

  // Folder Navigation
  let currentFolderRow = null;
  let childRows = [];

  if (rawFolderId) {
    const folderId = Number.parseInt(rawFolderId, 10);
    if (!Number.isFinite(folderId)) {
      return res.status(400).json({ error: 'معرف المجلد غير صالح.' });
    }
    currentFolderRow = db.prepare(`
      SELECT n.*
      FROM library_nodes n
      INNER JOIN library_roots r ON r.id = n.root_id
      WHERE n.id = ? AND r.enabled = 1
    `).get(folderId);

    if (!currentFolderRow || currentFolderRow.node_type !== 'folder') {
      return res.status(404).json({ error: 'المجلد غير موجود أو تم نقله.' });
    }

    childRows = db.prepare('SELECT * FROM library_nodes WHERE parent_id = ?').all(currentFolderRow.id);
  } else {
    // Library Root ("المكتبة")
    if (singleRootMode) {
      currentFolderRow = rootNodes[0];
      childRows = db.prepare('SELECT * FROM library_nodes WHERE parent_id = ?').all(rootNodes[0].id);
    } else {
      currentFolderRow = null;
      childRows = rootNodes;
    }
  }

  const sorted = sortNodes(childRows, sortMode);
  const items = sorted.map((row) => serializeNode(row, currentFolderRow));
  const folders = items.filter((i) => i.nodeType === 'folder').length;
  const files = items.length - folders;

  const breadcrumbs = currentFolderRow
    ? buildBreadcrumbsForNode(currentFolderRow, singleRootMode)
    : [{ id: null, name: 'المكتبة' }];

  const isAtVirtualRoot = !rawFolderId;

  res.json({
    mode: 'browse',
    sort: sortMode,
    singleRootMode,
    isRoot: isAtVirtualRoot,
    currentFolder: currentFolderRow ? serializeNode(currentFolderRow) : null,
    parentFolderId:
      currentFolderRow && currentFolderRow.parent_id != null
        ? (singleRootMode && currentFolderRow.parent_id === rootNodes[0]?.id ? null : currentFolderRow.parent_id)
        : null,
    breadcrumbs,
    counts: { total: items.length, folders, files },
    items
  });
});

app.get('/api/library/node/:id', (req, res) => {
  const nodeId = Number.parseInt(req.params.id, 10);
  if (!Number.isFinite(nodeId)) {
    return res.status(400).json({ error: 'معرف غير صالح.' });
  }
  const node = db.prepare(`
    SELECT n.* FROM library_nodes n
    INNER JOIN library_roots r ON r.id = n.root_id
    WHERE n.id = ? AND r.enabled = 1
  `).get(nodeId);
  if (!node) {
    return res.status(404).json({ error: 'العنصر غير موجود.' });
  }

  const parent = node.parent_id
    ? db.prepare('SELECT * FROM library_nodes WHERE id = ?').get(node.parent_id)
    : null;
  const rootNodes = getEnabledRootNodes();
  const singleRootMode = rootNodes.length === 1;

  // Sibling playable files for seamless next/prev episode playback inside modal
  let siblings = [];
  if (node.parent_id != null && (node.node_type === 'video' || node.node_type === 'audio')) {
    const rawSiblings = db.prepare(`
      SELECT * FROM library_nodes
      WHERE parent_id = ? AND node_type = ?
    `).all(node.parent_id, node.node_type);
    siblings = sortNodes(rawSiblings, 'default').map((s) => serializeNode(s, parent));
  }

  res.json({
    node: serializeNode(node, parent),
    breadcrumbs: buildBreadcrumbsForNode(node, singleRootMode),
    siblings
  });
});

app.get('/api/library/article/:id', (req, res) => {
  const nodeId = Number.parseInt(req.params.id, 10);
  if (!Number.isFinite(nodeId)) return res.status(400).json({ error: 'معرف غير صالح.' });

  const node = db.prepare('SELECT * FROM library_nodes WHERE id = ? AND node_type = ?').get(nodeId, 'article');
  if (!node) return res.status(404).json({ error: 'المقال غير موجود.' });
  if (!isPathInsideAnyConfiguredRoot(node.full_path) || !fs.existsSync(node.full_path)) {
    return res.status(404).json({ error: 'ملف المقال غير متوفر على القرص.' });
  }

  const stat = fs.statSync(node.full_path);
  if (stat.size > 1024 * 1024) {
    return res.status(413).json({ error: 'حجم الملف النصي يتجاوز الحد المسموح للعرض (1 ميجابايت).' });
  }

  const content = fs.readFileSync(node.full_path, 'utf8');
  res.json({
    id: node.id,
    name: getEffectiveDisplayName(node),
    categoryLabel: node.category_label,
    content
  });
});

app.post('/api/library/node/:id/view', (req, res) => {
  const nodeId = Number.parseInt(req.params.id, 10);
  if (!Number.isFinite(nodeId)) return res.status(400).json({ error: 'معرف غير صالح.' });

  const existing = db.prepare('SELECT id, views FROM library_nodes WHERE id = ?').get(nodeId);
  if (!existing) return res.status(404).json({ error: 'العنصر غير موجود.' });

  db.prepare('UPDATE library_nodes SET views = views + 1 WHERE id = ?').run(nodeId);
  const updated = db.prepare('SELECT views FROM library_nodes WHERE id = ?').get(nodeId);
  res.json({ id: nodeId, views: Number(updated?.views || 0) });
});

app.get('/api/node-poster/:id', (req, res) => {
  const nodeId = Number.parseInt(req.params.id, 10);
  if (!Number.isFinite(nodeId)) return res.status(400).end();

  const node = db.prepare('SELECT custom_poster_path, disk_poster_path FROM library_nodes WHERE id = ?').get(nodeId);
  if (!node) return res.status(404).end();

  if (node.custom_poster_path) {
    const safeFile = path.basename(node.custom_poster_path);
    const full = path.join(POSTERS_DIR, safeFile);
    if (fs.existsSync(full)) {
      res.setHeader('Cache-Control', 'public, max-age=86400');
      return res.sendFile(full);
    }
  }

  if (node.disk_poster_path && isPathInsideAnyConfiguredRoot(node.disk_poster_path) && fs.existsSync(node.disk_poster_path)) {
    res.setHeader('Cache-Control', 'public, max-age=86400');
    return res.sendFile(node.disk_poster_path);
  }

  return res.status(404).end();
});

// ============================================================================
// 11. HTTP Range Streaming & Direct Downloads
// ============================================================================
function resolvePlayableNodeFile(nodeId) {
  const node = db.prepare(`
    SELECT n.* FROM library_nodes n
    INNER JOIN library_roots r ON r.id = n.root_id
    WHERE n.id = ? AND r.enabled = 1
  `).get(nodeId);

  if (!node || node.node_type === 'folder') return null;
  if (!isPathInsideAnyConfiguredRoot(node.full_path)) return null;
  if (!fs.existsSync(node.full_path)) return null;

  const stat = fs.statSync(node.full_path);
  if (!stat.isFile()) return null;
  return { node, stat };
}

function handleNodeStream(req, res) {
  const nodeId = Number.parseInt(req.params.id, 10);
  if (!Number.isFinite(nodeId)) return res.status(400).send('Invalid ID');

  const resolved = resolvePlayableNodeFile(nodeId);
  if (!resolved) return res.status(404).send('File not found');

  const { node, stat } = resolved;
  const totalSize = stat.size;
  const contentType = node.mime_type || getMimeType(node.full_path);
  const rangeHeader = req.headers.range;

  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Content-Type', contentType);
  res.setHeader('Cache-Control', 'no-cache');

  if (rangeHeader) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
    if (!match) {
      res.setHeader('Content-Range', `bytes */${totalSize}`);
      return res.status(416).end();
    }

    let start = match[1] ? Number.parseInt(match[1], 10) : 0;
    let end = match[2] ? Number.parseInt(match[2], 10) : totalSize - 1;

    if (!match[1] && match[2]) {
      const suffix = Number.parseInt(match[2], 10);
      start = Math.max(0, totalSize - suffix);
      end = totalSize - 1;
    }

    if (Number.isNaN(start) || Number.isNaN(end) || start < 0 || start >= totalSize || end < start) {
      res.setHeader('Content-Range', `bytes */${totalSize}`);
      return res.status(416).end();
    }
    end = Math.min(end, totalSize - 1);

    const chunkSize = end - start + 1;
    res.status(206);
    res.setHeader('Content-Range', `bytes ${start}-${end}/${totalSize}`);
    res.setHeader('Content-Length', chunkSize);

    if (req.method === 'HEAD') return res.end();

    const stream = fs.createReadStream(node.full_path, { start, end });
    stream.on('error', () => { if (!res.headersSent) res.status(500).end(); else res.end(); });
    req.on('close', () => stream.destroy());
    return stream.pipe(res);
  }

  res.status(200);
  res.setHeader('Content-Length', totalSize);
  if (req.method === 'HEAD') return res.end();

  const stream = fs.createReadStream(node.full_path);
  stream.on('error', () => { if (!res.headersSent) res.status(500).end(); else res.end(); });
  req.on('close', () => stream.destroy());
  return stream.pipe(res);
}

function handleNodeDownload(req, res) {
  const nodeId = Number.parseInt(req.params.id, 10);
  if (!Number.isFinite(nodeId)) return res.status(400).send('Invalid ID');

  const resolved = resolvePlayableNodeFile(nodeId);
  if (!resolved) return res.status(404).send('File not found');

  const { node, stat } = resolved;
  const downloadFileName = path.basename(node.full_path);
  const asciiFallback = downloadFileName.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_') || `file${node.extension || ''}`;
  const utf8Encoded = encodeURIComponent(downloadFileName);

  res.setHeader('Content-Type', node.mime_type || getMimeType(node.full_path));
  res.setHeader('Content-Disposition', `attachment; filename="${asciiFallback}"; filename*=UTF-8''${utf8Encoded}`);
  res.setHeader('Accept-Ranges', 'bytes');

  if (req.method === 'GET' && !req.headers.range) {
    try {
      db.prepare('UPDATE library_nodes SET views = views + 1 WHERE id = ?').run(nodeId);
    } catch (_e) { /* ignore */ }
  }

  const totalSize = stat.size;
  const rangeHeader = req.headers.range;

  if (rangeHeader) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
    if (match) {
      const start = match[1] ? Number.parseInt(match[1], 10) : 0;
      const end = Math.min(match[2] ? Number.parseInt(match[2], 10) : totalSize - 1, totalSize - 1);
      if (start >= 0 && start < totalSize && end >= start) {
        res.status(206);
        res.setHeader('Content-Range', `bytes ${start}-${end}/${totalSize}`);
        res.setHeader('Content-Length', end - start + 1);
        if (req.method === 'HEAD') return res.end();
        const stream = fs.createReadStream(node.full_path, { start, end });
        req.on('close', () => stream.destroy());
        return stream.pipe(res);
      }
    }
  }

  res.status(200);
  res.setHeader('Content-Length', totalSize);
  if (req.method === 'HEAD') return res.end();

  const stream = fs.createReadStream(node.full_path);
  stream.on('error', () => { if (!res.headersSent) res.status(500).end(); else res.end(); });
  req.on('close', () => stream.destroy());
  return stream.pipe(res);
}

app.get('/stream/node/:id', handleNodeStream);
app.head('/stream/node/:id', handleNodeStream);
app.get('/download/node/:id', handleNodeDownload);
app.head('/download/node/:id', handleNodeDownload);

// ============================================================================
// 12. Live Broadcast Public APIs
// ============================================================================
app.get('/api/live', (_req, res) => {
  const rows = db.prepare('SELECT * FROM live_channels WHERE is_active = 1 ORDER BY id DESC').all();
  res.json({
    channels: rows.map((ch) => ({
      id: ch.id,
      name: ch.name,
      category: ch.category,
      streamUrl: ch.stream_url,
      posterUrl: ch.poster_path ? `/uploads/posters/${encodeURIComponent(path.basename(ch.poster_path))}` : '',
      description: ch.description,
      views: Number(ch.views || 0)
    }))
  });
});

app.post('/api/live/:id/view', (req, res) => {
  const id = Number.parseInt(req.params.id, 10);
  if (!Number.isFinite(id)) return res.status(400).json({ error: 'معرف غير صالح.' });
  db.prepare('UPDATE live_channels SET views = views + 1 WHERE id = ?').run(id);
  const row = db.prepare('SELECT views FROM live_channels WHERE id = ?').get(id);
  res.json({ id, views: Number(row?.views || 0) });
});

// ============================================================================
// 13. Admin Auth APIs
// ============================================================================
app.get('/api/admin/auth/status', (req, res) => {
  const configured = isAdminConfigured();
  const token = extractAdminToken(req);
  const authenticated = configured && isValidAdminSession(token);
  res.json({ configured, authenticated });
});

app.post('/api/admin/auth/setup', (req, res) => {
  if (isAdminConfigured()) {
    return res.status(409).json({ error: 'تم إعداد كلمة مرور المدير مسبقاً.' });
  }
  const password = String(req.body?.password || '').trim();
  if (password.length < 4) {
    return res.status(400).json({ error: 'يجب أن تتكون كلمة المرور من 4 أحرف على الأقل.' });
  }
  const { salt, hash } = hashPassword(password);
  setSetting('admin_password_salt', salt);
  setSetting('admin_password_hash', hash);
  const token = createAdminSession();
  res.json({ ok: true, token });
});

app.post('/api/admin/auth/login', (req, res) => {
  if (!isAdminConfigured()) {
    return res.status(400).json({ error: 'لم يتم إعداد كلمة مرور المدير بعد.' });
  }
  const password = String(req.body?.password || '');
  const salt = getSetting('admin_password_salt', '');
  const hash = getSetting('admin_password_hash', '');
  if (!verifyPassword(password, salt, hash)) {
    return res.status(401).json({ error: 'كلمة المرور غير صحيحة.' });
  }
  const token = createAdminSession();
  res.json({ ok: true, token });
});

app.post('/api/admin/auth/logout', (req, res) => {
  const token = extractAdminToken(req);
  if (token) adminSessions.delete(token);
  res.json({ ok: true });
});

app.post('/api/admin/auth/change-password', requireAdminAuth, (req, res) => {
  const currentPassword = String(req.body?.currentPassword || '');
  const newPassword = String(req.body?.newPassword || '').trim();
  if (newPassword.length < 4) {
    return res.status(400).json({ error: 'كلمة المرور الجديدة يجب أن تكون 4 أحرف على الأقل.' });
  }
  const salt = getSetting('admin_password_salt', '');
  const hash = getSetting('admin_password_hash', '');
  if (!verifyPassword(currentPassword, salt, hash)) {
    return res.status(401).json({ error: 'كلمة المرور الحالية غير صحيحة.' });
  }
  const nextCreds = hashPassword(newPassword);
  setSetting('admin_password_salt', nextCreds.salt);
  setSetting('admin_password_hash', nextCreds.hash);
  res.json({ ok: true });
});

// ============================================================================
// 14. Admin Dashboard, Roots, Re-index, Folder Creation & Poster Management
// ============================================================================
app.get('/api/admin/dashboard', requireAdminAuth, (_req, res) => {
  const lanAddresses = getLanAddresses();
  const primaryLanUrl = lanAddresses[0] ? lanAddresses[0].url : `http://localhost:${PORT}`;

  const roots = db.prepare(`
    SELECT
      r.*,
      (SELECT id FROM library_nodes WHERE root_id = r.id AND parent_id IS NULL LIMIT 1) AS root_node_id,
      (SELECT COUNT(*) FROM library_nodes WHERE root_id = r.id AND node_type = 'folder' AND parent_id IS NOT NULL) AS folder_count,
      (SELECT COUNT(*) FROM library_nodes WHERE root_id = r.id AND node_type != 'folder') AS file_count
    FROM library_roots r
    ORDER BY r.sort_order ASC, r.id ASC
  `).all();

  const stats = db.prepare(`
    SELECT
      SUM(CASE WHEN node_type = 'folder' AND parent_id IS NOT NULL THEN 1 ELSE 0 END) AS totalFolders,
      SUM(CASE WHEN node_type != 'folder' THEN 1 ELSE 0 END) AS totalFiles,
      SUM(CASE WHEN node_type = 'video' THEN 1 ELSE 0 END) AS totalVideos,
      SUM(CASE WHEN node_type = 'download' THEN 1 ELSE 0 END) AS totalDownloads,
      COALESCE(SUM(views), 0) AS totalViews
    FROM library_nodes
  `).get();

  const cutoffMs = Date.now() - NEW_BADGE_WINDOW_MS;
  const newCountRow = db.prepare(`
    SELECT COUNT(*) AS cnt FROM library_nodes
    WHERE parent_id IS NOT NULL AND latest_activity_ms >= ?
  `).get(cutoffMs);

  const liveCountRow = db.prepare('SELECT COUNT(*) AS cnt FROM live_channels WHERE is_active = 1').get();
  const autoScanMinutes = Number.parseInt(getSetting('auto_scan_interval_minutes', '0'), 10) || 0;

  let lastSummary = scanRuntime.lastSummary;
  if (!lastSummary) {
    try {
      const saved = getSetting('last_reindex_summary', '');
      if (saved) lastSummary = JSON.parse(saved);
    } catch (_e) { /* ignore */ }
  }

  res.json({
    primaryLanUrl,
    lanAddresses,
    port: PORT,
    isPkg: IS_PKG,
    runtimeDir: RUNTIME_DIR,
    dbPath: DB_PATH,
    postersDir: POSTERS_DIR,
    defaultLibraryDir: DEFAULT_LIBRARY_DIR,
    autoScanMinutes,
    scanInProgress: scanRuntime.inProgress,
    lastSummary,
    stats: {
      totalRoots: roots.length,
      totalFolders: Number(stats?.totalFolders || 0),
      totalFiles: Number(stats?.totalFiles || 0),
      totalVideos: Number(stats?.totalVideos || 0),
      totalDownloads: Number(stats?.totalDownloads || 0),
      totalViews: Number(stats?.totalViews || 0),
      newItems7Days: Number(newCountRow?.cnt || 0),
      liveChannels: Number(liveCountRow?.cnt || 0)
    },
    roots: roots.map((r) => ({
      id: r.id,
      name: r.name,
      rootPath: r.root_path,
      enabled: Boolean(r.enabled),
      existsOnDisk: fs.existsSync(r.root_path),
      rootNodeId: r.root_node_id || null,
      folderCount: Number(r.folder_count || 0),
      fileCount: Number(r.file_count || 0),
      createdAt: r.created_at
    }))
  });
});

app.post('/api/admin/verify-path', requireAdminAuth, (req, res) => {
  const inputPath = normalizeDiskPath(req.body?.path || '');
  if (!inputPath) {
    return res.status(400).json({ ok: false, error: 'يرجى إدخال مسار المجلد على القرص.' });
  }
  if (isBlockedSystemPath(inputPath)) {
    return res.status(403).json({ ok: false, error: 'لا يُسمح بإضافة مجلدات النظام الحساسة.' });
  }
  if (!isWithinAllowedEnvRoots(inputPath)) {
    return res.status(403).json({ ok: false, error: 'المسار خارج نطاق ALLOWED_MEDIA_ROOTS المحدد في ملف .env.' });
  }
  if (!fs.existsSync(inputPath)) {
    return res.json({ ok: false, exists: false, normalizedPath: inputPath, error: 'المسار غير موجود على قرص السيرفر.' });
  }
  try {
    const stat = fs.statSync(inputPath);
    if (!stat.isDirectory()) {
      return res.json({ ok: false, exists: true, isDirectory: false, error: 'المسار المحدد يشير إلى ملف وليس مجلداً.' });
    }
    const entries = fs.readdirSync(inputPath, { withFileTypes: true });
    let subFolders = 0;
    let files = 0;
    for (const e of entries) {
      if (shouldIgnoreEntry(e.name)) continue;
      if (e.isDirectory()) subFolders += 1;
      else if (e.isFile()) files += 1;
    }
    return res.json({
      ok: true,
      exists: true,
      isDirectory: true,
      normalizedPath: inputPath,
      suggestedName: path.basename(inputPath) || 'المكتبة',
      subFolders,
      files
    });
  } catch (err) {
    return res.json({ ok: false, exists: true, error: `تعذر قراءة المجلد: ${err.message}` });
  }
});

app.post('/api/admin/roots', requireAdminAuth, (req, res) => {
  const rawPath = normalizeDiskPath(req.body?.rootPath || '');
  const customName = String(req.body?.name || '').trim();
  const createIfMissing = Boolean(req.body?.createIfMissing);

  if (!rawPath) {
    return res.status(400).json({ error: 'يرجى إدخال مسار المجلد الرئيسي على قرص Windows.' });
  }
  if (isBlockedSystemPath(rawPath)) {
    return res.status(403).json({ error: 'لا يُسمح بإضافة مجلدات النظام.' });
  }
  if (!isWithinAllowedEnvRoots(rawPath)) {
    return res.status(403).json({ error: 'المسار خارج النطاق المسموح به.' });
  }

  if (!fs.existsSync(rawPath)) {
    if (createIfMissing) {
      try {
        fs.mkdirSync(rawPath, { recursive: true });
      } catch (err) {
        return res.status(400).json({ error: `تعذر إنشاء المجلد على القرص: ${err.message}` });
      }
    } else {
      return res.status(400).json({ error: 'المجلد غير موجود على القرص. تحقق من المسار أو فعّل خيار إنشاء المجلد تلقائياً.' });
    }
  }

  if (!fs.statSync(rawPath).isDirectory()) {
    return res.status(400).json({ error: 'المسار المحدد ليس مجلداً.' });
  }

  const displayName = customName || path.basename(rawPath) || 'المكتبة الرئيسية';
  const existing = db.prepare('SELECT id FROM library_roots WHERE LOWER(root_path) = LOWER(?)').get(rawPath);
  if (existing) {
    return res.status(409).json({ error: 'هذا المجلد الرئيسي مضاف بالفعل في المكتبة.' });
  }

  const maxSort = db.prepare('SELECT COALESCE(MAX(sort_order), -1) AS m FROM library_roots').get();
  const inserted = db.prepare(
    'INSERT INTO library_roots (name, root_path, enabled, sort_order) VALUES (?, ?, 1, ?)'
  ).run(displayName, rawPath, Number(maxSort?.m ?? -1) + 1);

  const scanSummary = reindexLibrary('root_added');
  res.status(201).json({
    ok: true,
    id: inserted.lastInsertRowid,
    name: displayName,
    rootPath: rawPath,
    scanSummary
  });
});

app.patch('/api/admin/roots/:id', requireAdminAuth, (req, res) => {
  const id = Number.parseInt(req.params.id, 10);
  const root = db.prepare('SELECT * FROM library_roots WHERE id = ?').get(id);
  if (!root) return res.status(404).json({ error: 'المجلد الرئيسي غير موجود.' });

  const name = req.body?.name !== undefined ? String(req.body.name).trim() || root.name : root.name;
  const enabled = req.body?.enabled !== undefined ? (req.body.enabled ? 1 : 0) : root.enabled;

  db.prepare('UPDATE library_roots SET name = ?, enabled = ? WHERE id = ?').run(name, enabled, id);
  // Keep root node display name synced
  db.prepare('UPDATE library_nodes SET name = ? WHERE root_id = ? AND parent_id IS NULL').run(name, id);

  res.json({ ok: true });
});

app.delete('/api/admin/roots/:id', requireAdminAuth, (req, res) => {
  const id = Number.parseInt(req.params.id, 10);
  const root = db.prepare('SELECT * FROM library_roots WHERE id = ?').get(id);
  if (!root) return res.status(404).json({ error: 'المجلد الرئيسي غير موجود.' });

  db.prepare('DELETE FROM library_roots WHERE id = ?').run(id);
  res.json({ ok: true });
});

app.post('/api/admin/reindex', requireAdminAuth, (_req, res) => {
  try {
    const summary = reindexLibrary('manual');
    res.json({ ok: true, summary });
  } catch (err) {
    res.status(500).json({ error: `فشل تحديث الفهرس: ${err.message}` });
  }
});

app.put('/api/admin/scan-settings', requireAdminAuth, (req, res) => {
  const allowed = [0, 5, 15, 30, 60, 180, 360];
  const mins = Number.parseInt(req.body?.autoScanMinutes ?? '0', 10);
  const safeMins = allowed.includes(mins) ? mins : 0;
  setSetting('auto_scan_interval_minutes', String(safeMins));
  configurePeriodicReindex(safeMins);
  res.json({ ok: true, autoScanMinutes: safeMins });
});

// Create a real physical subfolder inside any existing folder node (or root)
app.post('/api/admin/folders/create', requireAdminAuth, (req, res) => {
  const parentNodeId = Number.parseInt(req.body?.parentNodeId, 10);
  const folderName = String(req.body?.folderName || '').trim();
  const posterDataUrl = String(req.body?.posterDataUrl || '').trim();

  if (!Number.isFinite(parentNodeId)) {
    return res.status(400).json({ error: 'يرجى تحديد المجلد الأب أولاً.' });
  }
  if (!folderName || /[<>:"/\\|?*\x00-\x1F]/.test(folderName) || folderName === '.' || folderName === '..') {
    return res.status(400).json({ error: 'اسم المجلد غير صالح (تجنب الرموز المحظورة مثل \\ / : * ? " < > |).' });
  }

  const parentNode = db.prepare('SELECT * FROM library_nodes WHERE id = ? AND node_type = ?').get(parentNodeId, 'folder');
  if (!parentNode) {
    return res.status(404).json({ error: 'المجلد الأب غير موجود.' });
  }
  if (!isPathInsideAnyConfiguredRoot(parentNode.full_path)) {
    return res.status(403).json({ error: 'المجلد الأب خارج نطاق المكتبة المصرح به.' });
  }

  const newDirPath = normalizeDiskPath(path.join(parentNode.full_path, folderName));
  if (fs.existsSync(newDirPath)) {
    return res.status(409).json({ error: 'يوجد مجلد بنفس هذا الاسم بالفعل داخل هذا المسار.' });
  }

  try {
    fs.mkdirSync(newDirPath, { recursive: true });
    let uploadedPosterFile = '';
    if (posterDataUrl) {
      uploadedPosterFile = saveBase64PosterToDisk(posterDataUrl, 'folder');
    }

    const summary = reindexLibrary('folder_created');
    const createdNode = db.prepare('SELECT * FROM library_nodes WHERE full_path = ?').get(newDirPath);

    if (createdNode && uploadedPosterFile) {
      db.prepare('UPDATE library_nodes SET custom_poster_path = ? WHERE id = ?').run(uploadedPosterFile, createdNode.id);
    }

    res.status(201).json({
      ok: true,
      node: createdNode ? serializeNode(db.prepare('SELECT * FROM library_nodes WHERE id = ?').get(createdNode.id)) : null,
      scanSummary: summary
    });
  } catch (err) {
    res.status(500).json({ error: `تعذر إنشاء المجلد: ${err.message}` });
  }
});

// Admin Nodes Explorer (for customizing posters, titles, descriptions, or drilling into folders)
app.get('/api/admin/nodes', requireAdminAuth, (req, res) => {
  const parentIdRaw = String(req.query.parentId || '').trim();
  const q = String(req.query.q || '').trim();
  const typeFilter = String(req.query.type || 'all').trim();

  const rootNodes = getEnabledRootNodes();
  const singleRootMode = rootNodes.length === 1;

  let rows = [];
  let currentFolder = null;
  let breadcrumbs = [{ id: null, name: 'المكتبة' }];

  if (q) {
    const conditions = [
      '(n.name LIKE @q OR n.custom_title LIKE @q OR n.raw_name LIKE @q OR n.relative_path LIKE @q)'
    ];
    if (typeFilter !== 'all') {
      conditions.push('n.node_type = @type');
    }
    rows = db.prepare(`
      SELECT n.* FROM library_nodes n
      INNER JOIN library_roots r ON r.id = n.root_id
      WHERE r.enabled = 1 AND ${conditions.join(' AND ')}
      LIMIT 300
    `).all({ q: `%${q}%`, type: typeFilter });
  } else if (parentIdRaw) {
    const pid = Number.parseInt(parentIdRaw, 10);
    currentFolder = db.prepare('SELECT * FROM library_nodes WHERE id = ?').get(pid) || null;
    if (currentFolder) {
      breadcrumbs = buildBreadcrumbsForNode(currentFolder, singleRootMode);
      const sql = typeFilter === 'all'
        ? 'SELECT * FROM library_nodes WHERE parent_id = ?'
        : 'SELECT * FROM library_nodes WHERE parent_id = ? AND node_type = ?';
      rows = typeFilter === 'all'
        ? db.prepare(sql).all(pid)
        : db.prepare(sql).all(pid, typeFilter);
    }
  } else {
    if (singleRootMode) {
      currentFolder = rootNodes[0];
      const sql = typeFilter === 'all'
        ? 'SELECT * FROM library_nodes WHERE parent_id = ?'
        : 'SELECT * FROM library_nodes WHERE parent_id = ? AND node_type = ?';
      rows = typeFilter === 'all'
        ? db.prepare(sql).all(rootNodes[0].id)
        : db.prepare(sql).all(rootNodes[0].id, typeFilter);
    } else {
      rows = rootNodes;
    }
  }

  const sorted = sortNodes(rows, 'default');
  res.json({
    currentFolder: currentFolder ? serializeNode(currentFolder) : null,
    breadcrumbs,
    nodes: sorted.map((row) => ({
      ...serializeNode(row, currentFolder),
      fullPath: row.full_path,
      hasDiskPoster: Boolean(row.disk_poster_path && fs.existsSync(row.disk_poster_path)),
      hasCustomPoster: Boolean(row.custom_poster_path)
    }))
  });
});

app.put('/api/admin/nodes/:id', requireAdminAuth, (req, res) => {
  const id = Number.parseInt(req.params.id, 10);
  const node = db.prepare('SELECT * FROM library_nodes WHERE id = ?').get(id);
  if (!node) return res.status(404).json({ error: 'العنصر غير موجود.' });

  const customTitle = req.body?.customTitle !== undefined ? String(req.body.customTitle).trim() : node.custom_title;
  const description = req.body?.description !== undefined ? String(req.body.description).trim() : node.description;
  const clearPoster = Boolean(req.body?.clearPoster);
  const posterDataUrl = String(req.body?.posterDataUrl || '').trim();

  let nextCustomPoster = node.custom_poster_path || '';

  try {
    if (clearPoster && nextCustomPoster) {
      removeUploadedPosterIfExists(nextCustomPoster);
      nextCustomPoster = '';
    }
    if (posterDataUrl) {
      const savedFile = saveBase64PosterToDisk(posterDataUrl, `node${id}`);
      if (nextCustomPoster) removeUploadedPosterIfExists(nextCustomPoster);
      nextCustomPoster = savedFile;
    }
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }

  db.prepare(`
    UPDATE library_nodes
    SET custom_title = ?, description = ?, custom_poster_path = ?, updated_at = datetime('now')
    WHERE id = ?
  `).run(customTitle, description, nextCustomPoster, id);

  const updated = db.prepare('SELECT * FROM library_nodes WHERE id = ?').get(id);
  res.json({ ok: true, node: serializeNode(updated) });
});

// ============================================================================
// 15. Admin Live Channels CRUD
// ============================================================================
app.get('/api/admin/live', requireAdminAuth, (_req, res) => {
  const rows = db.prepare('SELECT * FROM live_channels ORDER BY id DESC').all();
  res.json({
    channels: rows.map((ch) => ({
      id: ch.id,
      name: ch.name,
      category: ch.category,
      streamUrl: ch.stream_url,
      posterUrl: ch.poster_path ? `/uploads/posters/${encodeURIComponent(path.basename(ch.poster_path))}` : '',
      description: ch.description,
      isActive: Boolean(ch.is_active),
      views: Number(ch.views || 0)
    }))
  });
});

app.post('/api/admin/live', requireAdminAuth, (req, res) => {
  const name = String(req.body?.name || '').trim();
  const category = String(req.body?.category || 'بث مباشر').trim() || 'بث مباشر';
  const streamUrl = String(req.body?.streamUrl || '').trim();
  const description = String(req.body?.description || '').trim();
  const posterDataUrl = String(req.body?.posterDataUrl || '').trim();

  if (!name || !streamUrl) {
    return res.status(400).json({ error: 'اسم القناة ورابط البث المباشر مطلوبان.' });
  }
  if (!/^(https?|rtsp|rtmp):\/\//i.test(streamUrl)) {
    return res.status(400).json({ error: 'رابط البث يجب أن يبدأ بـ http:// أو https:// أو rtsp:// أو rtmp://' });
  }

  let posterFile = '';
  if (posterDataUrl) {
    try {
      posterFile = saveBase64PosterToDisk(posterDataUrl, 'live');
    } catch (err) {
      return res.status(400).json({ error: err.message });
    }
  }

  const inserted = db.prepare(`
    INSERT INTO live_channels (name, category, stream_url, poster_path, description, is_active)
    VALUES (?, ?, ?, ?, ?, 1)
  `).run(name, category, streamUrl, posterFile, description);

  res.status(201).json({ ok: true, id: inserted.lastInsertRowid });
});

app.delete('/api/admin/live/:id', requireAdminAuth, (req, res) => {
  const id = Number.parseInt(req.params.id, 10);
  const existing = db.prepare('SELECT * FROM live_channels WHERE id = ?').get(id);
  if (!existing) return res.status(404).json({ error: 'القناة غير موجودة.' });
  if (existing.poster_path) removeUploadedPosterIfExists(existing.poster_path);
  db.prepare('DELETE FROM live_channels WHERE id = ?').run(id);
  res.json({ ok: true });
});

// Fallback for SPA/unknown non-API routes
app.get('/admin', (_req, res) => res.redirect('/admin.html'));
app.use('/api', (_req, res) => res.status(404).json({ error: 'API endpoint not found' }));

// ============================================================================
// 16. Boot Sequence
// ============================================================================
async function startServer() {
  db = await initDatabase();
  ensureAdminPasswordFromEnv();
  bootstrapInitialLibrary();

  // Initial index build on startup
  const initialScan = reindexLibrary('startup');

  // Restore periodic auto-scan interval from settings or .env
  const savedInterval = getSetting('auto_scan_interval_minutes', '');
  const envInterval = String(process.env.AUTO_SCAN_INTERVAL_MINUTES || '0');
  const activeInterval = Number.parseInt(savedInterval !== '' ? savedInterval : envInterval, 10) || 0;
  if (savedInterval === '' && activeInterval > 0) {
    setSetting('auto_scan_interval_minutes', String(activeInterval));
  }
  configurePeriodicReindex(activeInterval);

  const server = app.listen(PORT, HOST, () => {
    const lanList = getLanAddresses();
    const primaryUrl = lanList[0] ? lanList[0].url : `http://localhost:${PORT}`;

    console.log('');
    console.log('====================================================================');
    console.log('   مجلة الكامل (Alkamel Magazine) — مكتبة المجلدات الهرمية المحلية');
    console.log('====================================================================');
    console.log(`  وضع التشغيل   : ${IS_PKG ? 'Standalone Windows EXE (pkg + sql.js)' : 'Node.js Runtime (sql.js)'}`);
    console.log(`  العنوان المحلي : http://localhost:${PORT}`);
    if (lanList.length > 0) {
      lanList.forEach((item, idx) => {
        const tag = idx === 0 ? '★ الشبكة المحلية (الرئيسي)' : '  عنوان شبكة إضافي       ';
        console.log(`  ${tag}: ${item.url}   (${item.interface})`);
      });
    } else {
      console.log(`  الشبكة المحلية : http://<SERVER-LAN-IP>:${PORT}`);
    }
    console.log(`  لوحة التحكم   : ${primaryUrl}/admin.html`);
    console.log('--------------------------------------------------------------------');
    console.log(`  قاعدة البيانات : ${DB_PATH}`);
    console.log(`  مجلد البوسترات : ${POSTERS_DIR}`);
    console.log(`  نتيجة الفحص   : ${initialScan.foldersIndexed || 0} مجلد | ${initialScan.filesIndexed || 0} ملف (${initialScan.durationMs || 0}ms)`);
    console.log('====================================================================');
    console.log('');
  });

  const gracefulShutdown = () => {
    console.log('\n[INFO] Shutting down Alkamel Magazine server safely...');
    if (scanRuntime.timer) clearInterval(scanRuntime.timer);
    server.close(() => {
      if (db) db.close();
      process.exit(0);
    });
    setTimeout(() => {
      if (db) db.close();
      process.exit(0);
    }, 3000).unref();
  };

  process.on('SIGINT', gracefulShutdown);
  process.on('SIGTERM', gracefulShutdown);
}

startServer().catch((err) => {
  console.error('[FATAL] Failed to start Alkamel Magazine server:', err);
  process.exit(1);
});
