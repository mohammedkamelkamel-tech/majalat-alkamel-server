'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const initSqlJs = require('sql.js');
const {
  normalizeArabicDigits,
  normalizeArabicSearchText,
  tokenizeNormalizedText,
  buildEnrichedIndexTokens,
  parseAltTitles
} = require('./smart-search');

const SESSION_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const SQLITE_HEADER = Buffer.from('SQLite format 3\0', 'ascii');
const REQUIRED_CORE_TABLES = ['app_settings', 'admin_users', 'sections', 'library_items'];
const CURRENT_SCHEMA_VERSION = 20261231;

/**
 * Canonical normalized path key for fast SQLite indexing & symbol-tolerant deduplication:
 * - Unifies slashes to '/', NFC, lowercase, converts Arabic-Indic digits, strips Arabic diacritics
 * - Normalizes alef/ta-marbuta/alef-maksura and strips decorative symbols (@, #, !, ~, *, etc.)
 *   per segment so "H:\افلام\2026 هندي@" and "H:\افلام\2026 هندي" map to the exact same path_norm.
 */
function normalizePathNorm(rawPath) {
  const raw = String(rawPath || '').normalize('NFC').trim();
  if (!raw) return '';
  const unified = raw.replace(/\\+/g, '/').replace(/\/+/g, '/').replace(/\/+$/, '');
  if (!unified) return '';
  const segments = unified.split('/');
  const normSegments = segments.map((seg, idx) => {
    const s = String(seg || '').trim();
    if (!s) return '';
    // Keep Windows drive root (e.g. "h:") intact
    if (idx === 0 && /^[a-zA-Z]:$/.test(s)) return s.toLowerCase();
    const cleaned = normalizeArabicDigits(s)
      .toLowerCase()
      .replace(/[\u064b-\u065f\u0670\u0640]/g, '')
      .replace(/[أإآٱ]/g, 'ا')
      .replace(/ة/g, 'ه')
      .replace(/ى/g, 'ي')
      .replace(/[@#!~*`^$%&+=|<>?"';:,]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    return cleaned || s.toLowerCase();
  });
  return normSegments.join('/');
}

const ROLE_PERMISSIONS = {
  admin: [
    'admin_panel', 'dashboard', 'sections', 'items', 'publish', 'edit', 'delete', 'pin',
    'live', 'news', 'requests', 'messages', 'chat_moderate', 'settings', 'users', 'database', 'server', 'logs', 'paths'
  ],
  moderator: [
    'admin_panel', 'dashboard', 'sections', 'items', 'publish', 'edit', 'delete', 'pin',
    'live', 'news', 'requests', 'messages', 'chat_moderate', 'paths'
  ],
  editor: [
    'admin_panel', 'dashboard', 'sections', 'items', 'publish', 'edit', 'delete', 'pin',
    'live', 'news', 'requests', 'messages', 'paths'
  ],
  contributor: [
    'admin_panel', 'dashboard', 'items', 'publish'
  ],
  viewer: [
    'admin_panel', 'dashboard'
  ],
  user: []
};

const ALL_PERMISSION_KEYS = [...ROLE_PERMISSIONS.admin];

function isRootAdminRole(role) {
  const normalized = String(role || '').trim().toLowerCase();
  return normalized === 'admin' || normalized === 'superadmin' || normalized === 'root';
}

function getRolePermissions(role, customJson = '') {
  if (isRootAdminRole(role)) {
    return [...ROLE_PERMISSIONS.admin];
  }
  const normalizedRole = Object.prototype.hasOwnProperty.call(ROLE_PERMISSIONS, role) ? role : 'user';
  if (customJson) {
    try {
      const parsed = JSON.parse(customJson);
      if (Array.isArray(parsed)) {
        const filtered = parsed.map((p) => String(p)).filter((p) => ALL_PERMISSION_KEYS.includes(p));
        // For 'user' role, an empty custom array intentionally keeps zero admin permissions
        if (normalizedRole === 'user') return filtered;
        if (filtered.length > 0) return filtered;
      }
    } catch (_e) { /* fallback to role defaults */ }
  }
  return [...ROLE_PERMISSIONS[normalizedRole]];
}

function hasPermission(user, permission) {
  if (!user) return false;
  if (isRootAdminRole(user.role)) return true;
  const perms = Array.isArray(user.permissions) ? user.permissions : getRolePermissions(user.role);
  return perms.includes(permission);
}

function canAccessAdminPanel(user) {
  if (!user) return false;
  if (isRootAdminRole(user.role)) return true;
  const perms = Array.isArray(user.permissions) ? user.permissions : getRolePermissions(user.role);
  return perms.includes('admin_panel') || perms.includes('dashboard');
}

function parseAllowedSectionIds(jsonStr) {
  if (!jsonStr) return [];
  try {
    const parsed = Array.isArray(jsonStr) ? jsonStr : JSON.parse(jsonStr);
    if (!Array.isArray(parsed)) return [];
    return [...new Set(
      parsed.map((v) => Number.parseInt(v, 10)).filter((n) => Number.isInteger(n) && n > 0)
    )];
  } catch (_e) {
    return [];
  }
}

const DEFAULT_USER_PREFERENCES = {
  theme: 'dark',
  defaultSort: 'default',
  articleFontScale: 1,
  autoplayNext: true,
  subtitlesDefaultOn: true,
  defaultVolume: 1
};

function sanitizeUserPreferences(raw = {}, base = DEFAULT_USER_PREFERENCES) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const merged = { ...DEFAULT_USER_PREFERENCES, ...(base || {}) };
  if (src.theme === 'dark' || src.theme === 'light') merged.theme = src.theme;
  if (['default', 'newest', 'views'].includes(src.defaultSort)) merged.defaultSort = src.defaultSort;
  if (src.articleFontScale !== undefined) {
    const scale = Number.parseFloat(src.articleFontScale);
    if (Number.isFinite(scale)) {
      merged.articleFontScale = Number(Math.max(0.85, Math.min(1.5, scale)).toFixed(2));
    }
  }
  if (src.autoplayNext !== undefined) merged.autoplayNext = Boolean(src.autoplayNext);
  if (src.subtitlesDefaultOn !== undefined) merged.subtitlesDefaultOn = Boolean(src.subtitlesDefaultOn);
  if (src.defaultVolume !== undefined) {
    const vol = Number.parseFloat(src.defaultVolume);
    if (Number.isFinite(vol)) {
      merged.defaultVolume = Number(Math.max(0, Math.min(1, vol)).toFixed(2));
    }
  }
  return merged;
}

function parseUserPreferences(jsonStr) {
  if (!jsonStr) return { ...DEFAULT_USER_PREFERENCES };
  try {
    const parsed = typeof jsonStr === 'string' ? JSON.parse(jsonStr) : jsonStr;
    return sanitizeUserPreferences(parsed);
  } catch (_e) {
    return { ...DEFAULT_USER_PREFERENCES };
  }
}

function parseSectionAcl(jsonStr) {
  if (!jsonStr) return [];
  try {
    const parsed = JSON.parse(jsonStr);
    if (!Array.isArray(parsed)) return [];
    return [...new Set(parsed.map((v) => String(v || '').trim().toLowerCase()).filter(Boolean))];
  } catch (_e) {
    return [];
  }
}

function matchesSectionAcl(user, aclList) {
  if (!user) return false;
  if (isRootAdminRole(user.role)) return true;
  if (!Array.isArray(aclList) || aclList.length === 0) return true;
  const roleKey = String(user.role || '').toLowerCase();
  const userKey = `user:${String(user.username || '').toLowerCase()}`;
  const idKey = `uid:${Number(user.id || 0)}`;
  return aclList.includes(roleKey) || aclList.includes(userKey) || aclList.includes(idKey);
}

function canUserPublishInSection(user, sectionRow) {
  if (!user) return false;
  if (isRootAdminRole(user.role)) return true;
  const hasGlobal = hasPermission(user, 'publish') || hasPermission(user, 'items');
  if (!hasGlobal) return false;
  const acl = parseSectionAcl(sectionRow?.allowed_publishers_json);
  return matchesSectionAcl(user, acl);
}

function canUserEditInSection(user, sectionRow, itemRow = null) {
  if (!user) return false;
  if (isRootAdminRole(user.role)) return true;
  const acl = parseSectionAcl(sectionRow?.allowed_editors_json);
  if (acl.length > 0) {
    if (!matchesSectionAcl(user, acl)) return false;
  }
  if (hasPermission(user, 'edit')) return true;
  // Contributors may edit their own authored items if section ACL allows
  if (
    itemRow &&
    hasPermission(user, 'publish') &&
    Number(itemRow.created_by_user_id || 0) === Number(user.id || -1)
  ) {
    return true;
  }
  return false;
}

class SqlJsAdapter {
  constructor(SQL, sqlDb, filePath) {
    this._SQL = SQL;
    this._db = sqlDb;
    this._filePath = filePath;
    this._inTransaction = false;
    this._dirty = false;
    this._frozen = false;
    this._freezeReason = '';
  }

  beginRestoreFreeze(reason = 'جاري استعادة النسخة الاحتياطية...') {
    this._frozen = true;
    this._freezeReason = String(reason || 'جاري استعادة النسخة الاحتياطية...');
  }

  endRestoreFreeze() {
    this._frozen = false;
    this._freezeReason = '';
  }

  isRestoreFrozen() {
    return Boolean(this._frozen);
  }

  _atomicReplaceFile(tmpPath, targetPath, rawBuffer) {
    let lastErr = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        fs.renameSync(tmpPath, targetPath);
        return;
      } catch (err) {
        lastErr = err;
        // On Windows, transient EPERM/EBUSY can happen if an indexer briefly opens the file
        if (err && (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES')) {
          try {
            fs.copyFileSync(tmpPath, targetPath);
            try { fs.unlinkSync(tmpPath); } catch (_uErr) { /* ignore */ }
            return;
          } catch (copyErr) {
            lastErr = copyErr;
          }
        } else {
          break;
        }
      }
    }
    try {
      fs.writeFileSync(targetPath, rawBuffer);
      if (fs.existsSync(tmpPath)) {
        try { fs.unlinkSync(tmpPath); } catch (_e) { /* ignore */ }
      }
    } catch (writeErr) {
      throw lastErr || writeErr;
    }
  }

  _bindParams(stmt, args) {
    if (!args || args.length === 0) return;
    if (
      args.length === 1 &&
      args[0] &&
      typeof args[0] === 'object' &&
      !Array.isArray(args[0]) &&
      !Buffer.isBuffer(args[0])
    ) {
      const bound = {};
      for (const [key, value] of Object.entries(args[0])) {
        const paramKey =
          key.startsWith('@') || key.startsWith(':') || key.startsWith('$')
            ? key
            : `@${key}`;
        bound[paramKey] = value === undefined ? null : value;
      }
      stmt.bind(bound);
    } else {
      stmt.bind(args.map((v) => (v === undefined ? null : v)));
    }
  }

  exportBuffer() {
    return Buffer.from(this._db.export());
  }

  persist(force = false) {
    if (!force && !this._dirty) return;
    const buffer = this.exportBuffer();
    const tmpPath = `${this._filePath}.tmp`;
    fs.mkdirSync(path.dirname(this._filePath), { recursive: true });
    fs.writeFileSync(tmpPath, buffer);
    this._atomicReplaceFile(tmpPath, this._filePath, buffer);
    this._dirty = false;
  }

  /**
   * Validates a SQLite3 binary buffer without modifying the active database.
   * Ensures failed restore attempts never mutate state or leave behind redundant pre-restore backups.
   */
  validateBuffer(rawBuffer) {
    const buffer = Buffer.isBuffer(rawBuffer) ? rawBuffer : Buffer.from(rawBuffer || []);
    if (buffer.length < 100 || !buffer.subarray(0, 16).equals(SQLITE_HEADER)) {
      throw new Error('ملف النسخة الاحتياطية غير صالح (ليس قاعدة بيانات SQLite سليمة).');
    }

    let candidate = null;
    try {
      candidate = new this._SQL.Database(new Uint8Array(buffer));
      const integrityStmt = candidate.prepare('PRAGMA integrity_check;');
      let integrityOk = false;
      try {
        if (integrityStmt.step()) {
          const val = String(Object.values(integrityStmt.getAsObject())[0] || '').toLowerCase();
          integrityOk = val === 'ok';
        }
      } finally {
        integrityStmt.free();
      }
      if (!integrityOk) {
        throw new Error('فشل فحص سلامة قاعدة البيانات (Integrity Check).');
      }

      const tblStmt = candidate.prepare("SELECT name FROM sqlite_master WHERE type = 'table'");
      const tableSet = new Set();
      try {
        while (tblStmt.step()) {
          tableSet.add(String(tblStmt.getAsObject().name || ''));
        }
      } finally {
        tblStmt.free();
      }

      const missing = REQUIRED_CORE_TABLES.filter((t) => !tableSet.has(t));
      if (missing.length > 0) {
        throw new Error(`النسخة الاحتياطية لا تحتوي على جداول استراحة الكامل الأساسية (${missing.join(', ')}).`);
      }

      return { ok: true, sizeBytes: buffer.length };
    } finally {
      if (candidate) {
        try { candidate.close(); } catch (_e) { /* ignore */ }
      }
    }
  }

  /**
   * Reloads the active SQLite database instance directly from disk (magazine.db)
   * so any external or restored data is immediately visible without restarting the server.
   */
  reloadFromDisk() {
    if (!this._filePath || !fs.existsSync(this._filePath)) {
      return { ok: false };
    }
    const diskBuf = fs.readFileSync(this._filePath);
    if (diskBuf.length < 100 || !diskBuf.subarray(0, 16).equals(SQLITE_HEADER)) {
      throw new Error('تعذر إعادة تحميل قاعدة البيانات من القرص (الملف غير صالح).');
    }
    const fresh = new this._SQL.Database(new Uint8Array(diskBuf));
    const previous = this._db;
    this._db = fresh;
    this._inTransaction = false;
    this._suppressPersist = true;
    try {
      ensureSchemaTables(this);
    } finally {
      this._suppressPersist = false;
    }
    this._dirty = false;
    try { previous.close(); } catch (_e) { /* ignore */ }
    return { ok: true, sizeBytes: diskBuf.length };
  }

  /**
   * Validates a SQLite3 binary buffer via a temporary staging file, checks schema tables & integrity,
   * then safely closes the previous SQLite instance, swaps in the verified DB, and atomically replaces magazine.db on disk.
   */
  restoreFromBuffer(rawBuffer) {
    const buffer = Buffer.isBuffer(rawBuffer) ? rawBuffer : Buffer.from(rawBuffer || []);
    if (buffer.length < 100 || !buffer.subarray(0, 16).equals(SQLITE_HEADER)) {
      throw new Error('ملف النسخة الاحتياطية غير صالح (ليس قاعدة بيانات SQLite سليمة).');
    }

    const stagingPath = `${this._filePath}.restore.${process.pid}.${Date.now()}.tmp`;
    let candidate = null;
    try {
      // 1. Stage to temporary file first and read back to ensure intact disk I/O
      fs.mkdirSync(path.dirname(this._filePath), { recursive: true });
      fs.writeFileSync(stagingPath, buffer);
      const stagedBuf = fs.readFileSync(stagingPath);
      if (stagedBuf.length < 100 || !stagedBuf.subarray(0, 16).equals(SQLITE_HEADER)) {
        throw new Error('فشل التحقق من الملف المؤقت لقاعدة البيانات قبل الاستبدال.');
      }

      // 2. Verify SQLite integrity & required core tables on staged buffer
      candidate = new this._SQL.Database(new Uint8Array(stagedBuf));
      const integrityStmt = candidate.prepare('PRAGMA integrity_check;');
      let integrityOk = false;
      try {
        if (integrityStmt.step()) {
          const val = String(Object.values(integrityStmt.getAsObject())[0] || '').toLowerCase();
          integrityOk = val === 'ok';
        }
      } finally {
        integrityStmt.free();
      }
      if (!integrityOk) {
        throw new Error('فشل فحص سلامة قاعدة البيانات (Integrity Check).');
      }

      const tblStmt = candidate.prepare("SELECT name FROM sqlite_master WHERE type = 'table'");
      const tableSet = new Set();
      try {
        while (tblStmt.step()) {
          tableSet.add(String(tblStmt.getAsObject().name || ''));
        }
      } finally {
        tblStmt.free();
      }

      const missing = REQUIRED_CORE_TABLES.filter((t) => !tableSet.has(t));
      if (missing.length > 0) {
        throw new Error(`النسخة الاحتياطية لا تحتوي على جداول استراحة الكامل الأساسية (${missing.join(', ')}).`);
      }

      // 3. Safely close previous SQLite instance (checkpoint & remove any WAL/SHM/journal sidecars),
      //    swap in verified candidate, run migrations & atomically replace magazine.db
      const previous = this._db;
      try { previous.exec('PRAGMA wal_checkpoint(TRUNCATE);'); } catch (_e) { /* sql.js in-memory */ }
      this._db = candidate;
      candidate = null;
      this._inTransaction = false;
      this._suppressPersist = true;
      try {
        ensureSchemaTables(this);
      } finally {
        this._suppressPersist = false;
      }
      try { previous.close(); } catch (_e) { /* ignore */ }

      for (const suffix of ['-wal', '-shm', '-journal']) {
        const sidecar = `${this._filePath}${suffix}`;
        if (fs.existsSync(sidecar)) {
          try { fs.unlinkSync(sidecar); } catch (_scErr) { /* best-effort */ }
        }
      }

      const finalBuffer = this.exportBuffer();
      if (finalBuffer.length < 100 || !finalBuffer.subarray(0, 16).equals(SQLITE_HEADER)) {
        throw new Error('فشل تجهيز ملف قاعدة البيانات النهائي بعد الترحيل.');
      }
      fs.writeFileSync(stagingPath, finalBuffer);
      this._atomicReplaceFile(stagingPath, this._filePath, finalBuffer);
      this._dirty = false;
      return { ok: true, sizeBytes: finalBuffer.length };
    } finally {
      if (candidate) {
        try { candidate.close(); } catch (_e) { /* ignore */ }
      }
      if (fs.existsSync(stagingPath)) {
        try { fs.unlinkSync(stagingPath); } catch (_e) { /* ignore */ }
      }
    }
  }

  _removeWalSidecarsSync() {
    if (!this._filePath) return;
    for (const suffix of ['-wal', '-shm', '-journal']) {
      const sidecar = `${this._filePath}${suffix}`;
      if (fs.existsSync(sidecar)) {
        try { fs.unlinkSync(sidecar); } catch (_scErr) { /* best-effort */ }
      }
    }
  }

  /**
   * Stage 2 helper (`db-checkpoint`): runs WAL checkpoint, flushes dirty state,
   * clears stale WAL/SHM/journal sidecars, and returns an exact live SQLite buffer snapshot.
   */
  checkpointAndPrepareSwap() {
    if (!this._db) {
      throw new Error('اتصال قاعدة البيانات مغلق حالياً ولا يمكن تنفيذ checkpoint.');
    }
    try { this._db.exec('PRAGMA wal_checkpoint(TRUNCATE);'); } catch (_e) { /* sql.js in-memory */ }
    const liveBuffer = this.exportBuffer();
    if (this._dirty && this._filePath) {
      this.persist(true);
    }
    this._removeWalSidecarsSync();
    return {
      ok: true,
      liveBuffer,
      filePath: this._filePath,
      sizeBytes: liveBuffer.length
    };
  }

  /**
   * Creates an isolated staging SqlJsAdapter pointing to `stagedDbPath` from a SQLite buffer
   * so JSON imports & schema migrations never touch live `magazine.db` until atomic swap.
   */
  createStagingClone(baseBuffer, stagedDbPath) {
    const buf = Buffer.isBuffer(baseBuffer) ? baseBuffer : Buffer.from(baseBuffer || []);
    if (buf.length < 100 || !buf.subarray(0, 16).equals(SQLITE_HEADER)) {
      throw new Error('تعذر تهيئة نسخة قاعدة البيانات المؤقتة للاستعادة.');
    }
    const clonedSqlDb = new this._SQL.Database(new Uint8Array(buf));
    const adapter = new SqlJsAdapter(this._SQL, clonedSqlDb, stagedDbPath);
    adapter._suppressPersist = true;
    try {
      ensureSchemaTables(adapter);
    } finally {
      adapter._suppressPersist = false;
    }
    adapter._dirty = false;
    return adapter;
  }

  /**
   * Safely closes the live SQLite handle prior to swapping `magazine.db` on disk.
   */
  closeConnectionForSwap() {
    const prev = this._db;
    this._db = null;
    this._inTransaction = false;
    if (prev) {
      try { prev.exec('PRAGMA wal_checkpoint(TRUNCATE);'); } catch (_e) { /* ignore */ }
      try { prev.close(); } catch (_e) { /* ignore */ }
    }
    this._removeWalSidecarsSync();
    return { closed: true };
  }

  /**
   * Atomically replaces `magazine.db` with `stagedDbPath`, retrying with exponential backoff
   * on Windows file locks (EPERM / EBUSY / EACCES) after ensuring connections and WAL sidecars are closed.
   */
  async swapDatabaseFileWithRetry(stagedDbPath, { maxRetries = 6, baseDelayMs = 80 } = {}) {
    if (!this._filePath) {
      throw new Error('مسار ملف قاعدة البيانات غير معرف.');
    }
    if (!stagedDbPath || !fs.existsSync(stagedDbPath)) {
      throw new Error('ملف قاعدة البيانات المؤقت غير موجود قبل الاستبدال.');
    }

    await fs.promises.mkdir(path.dirname(this._filePath), { recursive: true });
    this._removeWalSidecarsSync();

    let lastErr = null;
    for (let attempt = 0; attempt < maxRetries; attempt++) {
      this._removeWalSidecarsSync();
      try {
        await fs.promises.rename(stagedDbPath, this._filePath);
        this._removeWalSidecarsSync();
        return { ok: true, attempts: attempt + 1, method: 'rename' };
      } catch (err) {
        lastErr = err;
        const code = err && err.code ? String(err.code) : '';
        if (code === 'EXDEV') {
          // Different filesystem: copy atomically via same-dir temp file then rename
          const sameDirTmp = `${this._filePath}.swap.${process.pid}.${Date.now()}.tmp`;
          try {
            await fs.promises.copyFile(stagedDbPath, sameDirTmp);
            await fs.promises.rename(sameDirTmp, this._filePath);
            try { await fs.promises.unlink(stagedDbPath); } catch (_u) { /* ignore */ }
            this._removeWalSidecarsSync();
            return { ok: true, attempts: attempt + 1, method: 'copy-rename' };
          } catch (exErr) {
            lastErr = exErr;
            try { await fs.promises.unlink(sameDirTmp); } catch (_u) { /* ignore */ }
          }
        } else if (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') {
          // Ensure active handle is fully closed and retry copy fallback on later attempts
          if (this._db) {
            this.closeConnectionForSwap();
          }
          if (attempt >= 2) {
            try {
              await fs.promises.copyFile(stagedDbPath, this._filePath);
              try { await fs.promises.unlink(stagedDbPath); } catch (_u) { /* ignore */ }
              this._removeWalSidecarsSync();
              return { ok: true, attempts: attempt + 1, method: 'copy-fallback' };
            } catch (copyErr) {
              lastErr = copyErr;
            }
          }
        } else {
          break;
        }
        const delayMs = Math.min(1000, baseDelayMs * Math.pow(2, attempt));
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }

    const lockErr = new Error(
      `تعذر استبدال ملف قاعدة البيانات (قد يكون مقفلاً من عملية أخرى): ${lastErr && lastErr.message ? lastErr.message : 'EPERM/EBUSY'}`
    );
    lockErr.code = (lastErr && lastErr.code) || 'DB_FILE_LOCKED';
    throw lockErr;
  }

  /**
   * Stage 5 helper (`reopen`): reopens `magazine.db` from disk, verifies integrity & required core tables,
   * runs schema migrations, and restores the active in-memory SQLite handle cleanly.
   */
  reopenFromDisk() {
    if (!this._filePath || !fs.existsSync(this._filePath)) {
      throw new Error('تعذر إعادة فتح قاعدة البيانات: ملف magazine.db غير موجود على القرص.');
    }
    const diskBuf = fs.readFileSync(this._filePath);
    if (diskBuf.length < 100 || !diskBuf.subarray(0, 16).equals(SQLITE_HEADER)) {
      throw new Error('تعذر إعادة فتح قاعدة البيانات من القرص (ترويسة SQLite غير صالحة).');
    }

    let fresh = null;
    try {
      fresh = new this._SQL.Database(new Uint8Array(diskBuf));
      const integrityStmt = fresh.prepare('PRAGMA integrity_check;');
      let integrityOk = false;
      try {
        if (integrityStmt.step()) {
          const val = String(Object.values(integrityStmt.getAsObject())[0] || '').toLowerCase();
          integrityOk = val === 'ok';
        }
      } finally {
        integrityStmt.free();
      }
      if (!integrityOk) {
        throw new Error('فشل فحص سلامة قاعدة البيانات عند إعادة الفتح (Integrity Check).');
      }

      const tblStmt = fresh.prepare("SELECT name FROM sqlite_master WHERE type = 'table'");
      const tableSet = new Set();
      try {
        while (tblStmt.step()) {
          tableSet.add(String(tblStmt.getAsObject().name || ''));
        }
      } finally {
        tblStmt.free();
      }
      const missing = REQUIRED_CORE_TABLES.filter((t) => !tableSet.has(t));
      if (missing.length > 0) {
        throw new Error(`قاعدة البيانات بعد إعادة الفتح تفتقر إلى الجداول الأساسية (${missing.join(', ')}).`);
      }

      const previous = this._db;
      this._db = fresh;
      fresh = null;
      this._inTransaction = false;
      this._suppressPersist = true;
      try {
        ensureSchemaTables(this);
      } finally {
        this._suppressPersist = false;
      }
      this._dirty = false;
      if (previous) {
        try { previous.close(); } catch (_e) { /* ignore */ }
      }
      return { ok: true, sizeBytes: diskBuf.length };
    } finally {
      if (fresh) {
        try { fresh.close(); } catch (_e) { /* ignore */ }
      }
    }
  }

  exec(sql) {
    this._db.exec(sql);
    this._dirty = true;
    if (!this._inTransaction && !this._suppressPersist) this.persist();
  }

  prepare(sql) {
    const adapter = this;
    const isInsertSql = /^\s*INSERT\b/i.test(sql);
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
          if (isInsertSql) {
            const idStmt = adapter._db.prepare('SELECT last_insert_rowid() AS id');
            try {
              if (idStmt.step()) {
                lastInsertRowid = Number(idStmt.getAsObject().id || 0);
              }
            } finally {
              idStmt.free();
            }
          }
          adapter._dirty = true;
          if (!adapter._inTransaction && !adapter._suppressPersist) adapter.persist();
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
      if (adapter._inTransaction) return fn(...args);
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

  vacuum() {
    this._db.exec('VACUUM;');
    this._dirty = true;
    this.persist(true);
  }

  close() {
    try { this.persist(); } catch (_e) { /* ignore */ }
    try { this._db.close(); } catch (_e) { /* ignore */ }
  }
}

const SCRYPT_OPTIONS = { N: 16384, r: 8, p: 1 };

function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.scryptSync(String(password), salt, 64, SCRYPT_OPTIONS).toString('hex');
  return { salt, hash };
}

function verifyPassword(password, salt, expectedHash) {
  try {
    const derived = crypto.scryptSync(String(password), salt, 64, SCRYPT_OPTIONS);
    const expected = Buffer.from(expectedHash, 'hex');
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  } catch (_e) {
    return false;
  }
}

function ensureSchemaTables(db) {
  const prevSuppress = Boolean(db._suppressPersist);
  db._suppressPersist = true;
  try {
    return ensureSchemaTablesInternal(db);
  } finally {
    db._suppressPersist = prevSuppress;
  }
}

function ensureSchemaTablesInternal(db) {
  db.exec('PRAGMA foreign_keys = ON;');
  try { db.exec('PRAGMA busy_timeout = 5000;'); } catch (_e) { /* ignore */ }
  try { db.exec('PRAGMA wal_checkpoint(TRUNCATE);'); } catch (_e) { /* ignore */ }
  try { db.exec('PRAGMA journal_mode = MEMORY;'); } catch (_e) { /* in-memory sql.js fallback */ }
  try { db.exec('PRAGMA synchronous = NORMAL;'); } catch (_e) { /* ignore */ }
  try { db.exec('PRAGMA temp_store = MEMORY;'); } catch (_e) { /* ignore */ }
  try { db.exec('PRAGMA cache_size = -16384;'); } catch (_e) { /* ignore */ }

  // Fast-path: if schema user_version already matches CURRENT_SCHEMA_VERSION and all core tables exist,
  // skip redundant DDL/column/index migrations so server startup opens port 3000 immediately.
  try {
    const verRow = db.prepare('PRAGMA user_version;').get();
    const curVer = Number(verRow ? Object.values(verRow)[0] : 0) || 0;
    if (curVer === CURRENT_SCHEMA_VERSION) {
      const existingTables = new Set(
        db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => String(r.name || ''))
      );
      if (REQUIRED_CORE_TABLES.every((t) => existingTables.has(t))) {
        return false;
      }
    }
  } catch (_fastErr) { /* fall through to full schema migration */ }

  db.exec(`
    CREATE TABLE IF NOT EXISTS app_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS admin_users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL UNIQUE,
      display_name TEXT NOT NULL DEFAULT '',
      avatar_path TEXT NOT NULL DEFAULT '',
      role TEXT NOT NULL DEFAULT 'user',
      permissions_json TEXT NOT NULL DEFAULT '[]',
      allowed_sections_json TEXT NOT NULL DEFAULT '[]',
      preferences_json TEXT NOT NULL DEFAULT '{}',
      password_salt TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      is_active INTEGER NOT NULL DEFAULT 1,
      last_login_at TEXT DEFAULT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS admin_sessions (
      token TEXT PRIMARY KEY,
      session_id TEXT NOT NULL DEFAULT '',
      user_id INTEGER NOT NULL,
      remember INTEGER NOT NULL DEFAULT 1,
      ip_address TEXT NOT NULL DEFAULT '',
      user_agent TEXT NOT NULL DEFAULT '',
      created_at_ms INTEGER NOT NULL,
      last_active_at_ms INTEGER NOT NULL DEFAULT 0,
      expires_at_ms INTEGER NOT NULL,
      FOREIGN KEY (user_id) REFERENCES admin_users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS auth_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER DEFAULT NULL,
      username TEXT NOT NULL DEFAULT '',
      display_name TEXT NOT NULL DEFAULT '',
      role TEXT NOT NULL DEFAULT '',
      event_type TEXT NOT NULL,
      ip_address TEXT NOT NULL DEFAULT '',
      user_agent TEXT NOT NULL DEFAULT '',
      details TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_auth_logs_created ON auth_logs(created_at);
    CREATE INDEX IF NOT EXISTS idx_auth_logs_user ON auth_logs(user_id);

    CREATE TABLE IF NOT EXISTS sections (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      parent_id INTEGER DEFAULT NULL,
      name TEXT NOT NULL,
      subtitle TEXT NOT NULL DEFAULT '',
      alt_titles TEXT NOT NULL DEFAULT '',
      section_type TEXT NOT NULL DEFAULT 'main',
      poster_path TEXT NOT NULL DEFAULT '',
      gradient TEXT NOT NULL DEFAULT 'from-sky-700 via-slate-900 to-slate-950',
      icon TEXT NOT NULL DEFAULT 'folder',
      scan_paths_json TEXT NOT NULL DEFAULT '[]',
      auto_scan_enabled INTEGER NOT NULL DEFAULT 1,
      content_mode TEXT NOT NULL DEFAULT 'both',
      view_speed_kbps INTEGER NOT NULL DEFAULT 0,
      download_speed_kbps INTEGER NOT NULL DEFAULT 0,
      allow_downloads INTEGER NOT NULL DEFAULT 1,
      is_hidden INTEGER NOT NULL DEFAULT 0,
      sort_order INTEGER NOT NULL DEFAULT 0,
      allowed_publishers_json TEXT NOT NULL DEFAULT '[]',
      allowed_editors_json TEXT NOT NULL DEFAULT '[]',
      views INTEGER NOT NULL DEFAULT 0,
      last_sync_at TEXT DEFAULT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (parent_id) REFERENCES sections(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_sections_parent ON sections(parent_id);
    CREATE INDEX IF NOT EXISTS idx_sections_sort ON sections(sort_order);
    CREATE INDEX IF NOT EXISTS idx_sections_parent_hidden_sort ON sections(parent_id, is_hidden, sort_order, id);

    CREATE TABLE IF NOT EXISTS library_paths (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      label TEXT NOT NULL,
      disk_path TEXT NOT NULL UNIQUE,
      section_id INTEGER DEFAULT NULL,
      media_type TEXT NOT NULL DEFAULT 'mixed',
      is_enabled INTEGER NOT NULL DEFAULT 1,
      auto_scan INTEGER NOT NULL DEFAULT 1,
      last_scan_at TEXT DEFAULT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (section_id) REFERENCES sections(id) ON DELETE SET NULL
    );

    CREATE INDEX IF NOT EXISTS idx_library_paths_section ON library_paths(section_id);

    CREATE TABLE IF NOT EXISTS library_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      section_id INTEGER NOT NULL,
      parent_item_id INTEGER DEFAULT NULL,
      source_type TEXT NOT NULL DEFAULT 'auto',
      item_type TEXT NOT NULL DEFAULT 'folder',
      title TEXT NOT NULL,
      custom_title TEXT NOT NULL DEFAULT '',
      alt_titles TEXT NOT NULL DEFAULT '',
      subtitle TEXT NOT NULL DEFAULT '',
      description TEXT NOT NULL DEFAULT '',
      article_body TEXT NOT NULL DEFAULT '',
      full_path TEXT NOT NULL DEFAULT '',
      path_norm TEXT NOT NULL DEFAULT '',
      external_url TEXT NOT NULL DEFAULT '',
      relative_path TEXT NOT NULL DEFAULT '',
      raw_name TEXT NOT NULL DEFAULT '',
      disk_poster_path TEXT NOT NULL DEFAULT '',
      custom_poster_path TEXT NOT NULL DEFAULT '',
      media_assets_json TEXT NOT NULL DEFAULT '{}',
      selected_video_path TEXT NOT NULL DEFAULT '',
      selected_subtitle_path TEXT NOT NULL DEFAULT '',
      selected_poster_path TEXT NOT NULL DEFAULT '',
      gradient TEXT NOT NULL DEFAULT '',
      icon TEXT NOT NULL DEFAULT '',
      file_size INTEGER NOT NULL DEFAULT 0,
      mime_type TEXT NOT NULL DEFAULT '',
      extension TEXT NOT NULL DEFAULT '',
      child_count INTEGER NOT NULL DEFAULT 0,
      views INTEGER NOT NULL DEFAULT 0,
      category TEXT NOT NULL DEFAULT '',
      release_year INTEGER DEFAULT NULL,
      title_norm TEXT NOT NULL DEFAULT '',
      search_text_norm TEXT NOT NULL DEFAULT '',
      is_featured INTEGER NOT NULL DEFAULT 0,
      featured_order INTEGER NOT NULL DEFAULT 0,
      is_exclusive INTEGER NOT NULL DEFAULT 0,
      is_hidden INTEGER NOT NULL DEFAULT 0,
      stream_speed_kbps INTEGER NOT NULL DEFAULT 0,
      download_speed_kbps INTEGER NOT NULL DEFAULT 0,
      created_by_user_id INTEGER DEFAULT NULL,
      disk_mtime_ms INTEGER NOT NULL DEFAULT 0,
      latest_activity_ms INTEGER NOT NULL DEFAULT 0,
      first_seen_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (section_id) REFERENCES sections(id) ON DELETE CASCADE,
      FOREIGN KEY (parent_item_id) REFERENCES library_items(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_items_section ON library_items(section_id);
    CREATE INDEX IF NOT EXISTS idx_items_parent ON library_items(parent_item_id);
    CREATE INDEX IF NOT EXISTS idx_items_source ON library_items(source_type);
    CREATE INDEX IF NOT EXISTS idx_items_path ON library_items(full_path);
    CREATE INDEX IF NOT EXISTS idx_items_featured ON library_items(is_featured);
    CREATE INDEX IF NOT EXISTS idx_items_exclusive ON library_items(is_exclusive);
    CREATE INDEX IF NOT EXISTS idx_items_sec_source_path ON library_items(section_id, source_type, full_path);
    CREATE INDEX IF NOT EXISTS idx_items_sec_parent_hidden_act ON library_items(section_id, parent_item_id, is_hidden, latest_activity_ms DESC);
    CREATE INDEX IF NOT EXISTS idx_items_hidden_featured ON library_items(is_hidden, is_featured, featured_order);
    CREATE INDEX IF NOT EXISTS idx_items_hidden_exclusive ON library_items(is_hidden, is_exclusive, latest_activity_ms DESC);

    CREATE TABLE IF NOT EXISTS user_favorites (
      owner_key TEXT NOT NULL,
      item_id INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (owner_key, item_id),
      FOREIGN KEY (item_id) REFERENCES library_items(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_favorites_owner_created ON user_favorites(owner_key, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_favorites_item ON user_favorites(item_id);

    CREATE TABLE IF NOT EXISTS search_tokens (
      token TEXT NOT NULL,
      item_id INTEGER NOT NULL,
      section_id INTEGER NOT NULL,
      weight INTEGER NOT NULL DEFAULT 1,
      PRIMARY KEY (token, item_id),
      FOREIGN KEY (item_id) REFERENCES library_items(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_search_tokens_token_weight ON search_tokens(token, weight DESC, item_id);
    CREATE INDEX IF NOT EXISTS idx_search_tokens_item ON search_tokens(item_id);

    CREATE TABLE IF NOT EXISTS watch_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      item_id INTEGER DEFAULT NULL,
      section_id INTEGER DEFAULT NULL,
      item_title TEXT NOT NULL DEFAULT '',
      media_type TEXT NOT NULL DEFAULT 'video',
      action_type TEXT NOT NULL DEFAULT 'view',
      client_ip TEXT NOT NULL DEFAULT '',
      owner_key TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_watch_history_created ON watch_history(created_at);
    CREATE INDEX IF NOT EXISTS idx_watch_history_item ON watch_history(item_id);
    CREATE INDEX IF NOT EXISTS idx_watch_history_owner_created ON watch_history(owner_key, created_at DESC);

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

    CREATE TABLE IF NOT EXISTS news_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      body TEXT NOT NULL DEFAULT '',
      level TEXT NOT NULL DEFAULT 'info',
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS subscriber_requests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      requester_name TEXT NOT NULL DEFAULT 'مشترك',
      item_title TEXT NOT NULL,
      section_name TEXT NOT NULL DEFAULT '',
      notes TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'pending',
      admin_reply TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS subscriber_reports (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      item_id INTEGER DEFAULT NULL,
      item_title TEXT NOT NULL DEFAULT '',
      reason TEXT NOT NULL,
      details TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'open',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS subscriber_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sender_name TEXT NOT NULL DEFAULT 'مشترك',
      subject TEXT NOT NULL DEFAULT '',
      body TEXT NOT NULL,
      is_read INTEGER NOT NULL DEFAULT 0,
      admin_reply TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS activity_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      actor TEXT NOT NULL DEFAULT 'system',
      action TEXT NOT NULL,
      details TEXT NOT NULL DEFAULT '',
      level TEXT NOT NULL DEFAULT 'info',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_activity_logs_created ON activity_logs(created_at DESC);

    CREATE TABLE IF NOT EXISTS scan_errors (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      section_id INTEGER DEFAULT NULL,
      section_name TEXT NOT NULL DEFAULT '',
      target_path TEXT NOT NULL DEFAULT '',
      error_code TEXT NOT NULL DEFAULT 'SCAN_ERROR',
      message TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_scan_errors_section ON scan_errors(section_id);
    CREATE INDEX IF NOT EXISTS idx_scan_errors_created ON scan_errors(created_at);

    CREATE TABLE IF NOT EXISTS playback_progress (
      device_id TEXT NOT NULL,
      item_id INTEGER NOT NULL,
      video_index INTEGER NOT NULL DEFAULT 0,
      subtitle_index INTEGER NOT NULL DEFAULT -1,
      position_seconds REAL NOT NULL DEFAULT 0,
      duration_seconds REAL NOT NULL DEFAULT 0,
      completed INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (device_id, item_id),
      FOREIGN KEY (item_id) REFERENCES library_items(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_playback_device ON playback_progress(device_id, updated_at);

    -- Phase 11: Real-time Local LAN Chat, Private Rooms, Requests & Moderation
    CREATE TABLE IF NOT EXISTS chat_participants (
      participant_key TEXT PRIMARY KEY,
      user_id INTEGER DEFAULT NULL,
      guest_token TEXT NOT NULL DEFAULT '',
      nickname TEXT NOT NULL DEFAULT 'زائر',
      avatar_url TEXT NOT NULL DEFAULT '',
      avatar_preset TEXT NOT NULL DEFAULT 'sky',
      role TEXT NOT NULL DEFAULT 'guest',
      presence_status TEXT NOT NULL DEFAULT 'online',
      is_muted INTEGER NOT NULL DEFAULT 0,
      muted_until_ms INTEGER NOT NULL DEFAULT 0,
      mute_reason TEXT NOT NULL DEFAULT '',
      is_banned INTEGER NOT NULL DEFAULT 0,
      ban_reason TEXT NOT NULL DEFAULT '',
      banned_by TEXT NOT NULL DEFAULT '',
      last_ip TEXT NOT NULL DEFAULT '',
      last_seen_ms INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (user_id) REFERENCES admin_users(id) ON DELETE SET NULL
    );

    CREATE INDEX IF NOT EXISTS idx_chat_participants_guest ON chat_participants(guest_token);
    CREATE INDEX IF NOT EXISTS idx_chat_participants_user ON chat_participants(user_id);

    CREATE TABLE IF NOT EXISTS chat_private_rooms (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      room_key TEXT NOT NULL UNIQUE,
      requester_key TEXT NOT NULL,
      recipient_key TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at_ms INTEGER NOT NULL DEFAULT 0,
      updated_at_ms INTEGER NOT NULL DEFAULT 0
    );

    CREATE INDEX IF NOT EXISTS idx_chat_dm_requester ON chat_private_rooms(requester_key, status);
    CREATE INDEX IF NOT EXISTS idx_chat_dm_recipient ON chat_private_rooms(recipient_key, status);

    CREATE TABLE IF NOT EXISTS chat_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      room_type TEXT NOT NULL DEFAULT 'public',
      room_id TEXT NOT NULL DEFAULT 'public',
      sender_key TEXT NOT NULL,
      sender_user_id INTEGER DEFAULT NULL,
      sender_name TEXT NOT NULL DEFAULT 'زائر',
      sender_avatar_url TEXT NOT NULL DEFAULT '',
      sender_avatar_preset TEXT NOT NULL DEFAULT 'sky',
      sender_role TEXT NOT NULL DEFAULT 'guest',
      body TEXT NOT NULL,
      is_hidden INTEGER NOT NULL DEFAULT 0,
      hidden_by TEXT NOT NULL DEFAULT '',
      hidden_reason TEXT NOT NULL DEFAULT '',
      is_deleted INTEGER NOT NULL DEFAULT 0,
      deleted_by TEXT NOT NULL DEFAULT '',
      created_at_ms INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_chat_messages_room ON chat_messages(room_type, room_id, id DESC);
    CREATE INDEX IF NOT EXISTS idx_chat_messages_sender ON chat_messages(sender_key, created_at_ms DESC);

    CREATE TABLE IF NOT EXISTS chat_moderation_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      actor_user_id INTEGER DEFAULT NULL,
      actor_name TEXT NOT NULL DEFAULT 'system',
      actor_role TEXT NOT NULL DEFAULT 'system',
      action TEXT NOT NULL,
      target_key TEXT NOT NULL DEFAULT '',
      target_name TEXT NOT NULL DEFAULT '',
      message_id INTEGER DEFAULT NULL,
      reason TEXT NOT NULL DEFAULT '',
      duration_minutes INTEGER NOT NULL DEFAULT 0,
      created_at_ms INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_chat_mod_logs_created ON chat_moderation_logs(created_at_ms DESC);

    -- Phase 12: Internal Notifications & Scheduled Popup Announcements
    CREATE TABLE IF NOT EXISTS notifications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      type TEXT NOT NULL DEFAULT 'admin',
      title TEXT NOT NULL,
      body TEXT NOT NULL DEFAULT '',
      level TEXT NOT NULL DEFAULT 'info',
      internal_link TEXT NOT NULL DEFAULT '',
      image_url TEXT NOT NULL DEFAULT '',
      section_id INTEGER DEFAULT NULL,
      item_id INTEGER DEFAULT NULL,
      target_user_id INTEGER DEFAULT NULL,
      target_role TEXT NOT NULL DEFAULT '',
      created_by TEXT NOT NULL DEFAULT 'الإدارة',
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at_ms INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_notifications_active_created ON notifications(is_active, id DESC);
    CREATE INDEX IF NOT EXISTS idx_notifications_target_user ON notifications(target_user_id, id DESC);

    CREATE TABLE IF NOT EXISTS notification_reads (
      notification_id INTEGER NOT NULL,
      viewer_key TEXT NOT NULL,
      read_at_ms INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (notification_id, viewer_key),
      FOREIGN KEY (notification_id) REFERENCES notifications(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_notif_reads_viewer ON notification_reads(viewer_key);

    CREATE TABLE IF NOT EXISTS notification_preferences (
      viewer_key TEXT PRIMARY KEY,
      enabled INTEGER NOT NULL DEFAULT 1,
      new_content_enabled INTEGER NOT NULL DEFAULT 1,
      admin_notices_enabled INTEGER NOT NULL DEFAULT 1,
      popups_enabled INTEGER NOT NULL DEFAULT 1,
      sound_enabled INTEGER NOT NULL DEFAULT 0,
      updated_at_ms INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS popup_announcements (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      body TEXT NOT NULL DEFAULT '',
      image_path TEXT NOT NULL DEFAULT '',
      internal_link TEXT NOT NULL DEFAULT '',
      cta_label TEXT NOT NULL DEFAULT 'عرض التفاصيل',
      priority TEXT NOT NULL DEFAULT 'normal',
      status TEXT NOT NULL DEFAULT 'active',
      starts_at_ms INTEGER NOT NULL DEFAULT 0,
      ends_at_ms INTEGER NOT NULL DEFAULT 0,
      duration_minutes INTEGER NOT NULL DEFAULT 0,
      display_seconds INTEGER NOT NULL DEFAULT 0,
      max_shows_per_user INTEGER NOT NULL DEFAULT 1,
      cooldown_minutes INTEGER NOT NULL DEFAULT 1440,
      views_count INTEGER NOT NULL DEFAULT 0,
      clicks_count INTEGER NOT NULL DEFAULT 0,
      dismissals_count INTEGER NOT NULL DEFAULT 0,
      created_by TEXT NOT NULL DEFAULT 'الإدارة',
      stopped_by TEXT NOT NULL DEFAULT '',
      stopped_at_ms INTEGER NOT NULL DEFAULT 0,
      created_at_ms INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_announcements_status_schedule ON popup_announcements(status, starts_at_ms, ends_at_ms);

    CREATE TABLE IF NOT EXISTS announcement_impressions (
      announcement_id INTEGER NOT NULL,
      viewer_key TEXT NOT NULL,
      shown_count INTEGER NOT NULL DEFAULT 0,
      last_shown_ms INTEGER NOT NULL DEFAULT 0,
      dismissed_at_ms INTEGER NOT NULL DEFAULT 0,
      clicked_at_ms INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (announcement_id, viewer_key),
      FOREIGN KEY (announcement_id) REFERENCES popup_announcements(id) ON DELETE CASCADE
    );
  `);

  // Safe migration for pre-existing magazine.db files without newer columns
  const userCols = db.prepare('PRAGMA table_info(admin_users)').all();
  const userColNames = new Set(userCols.map((c) => c.name));
  if (!userColNames.has('permissions_json')) {
    db.exec("ALTER TABLE admin_users ADD COLUMN permissions_json TEXT NOT NULL DEFAULT '[]';");
  }
  if (!userColNames.has('avatar_path')) {
    db.exec("ALTER TABLE admin_users ADD COLUMN avatar_path TEXT NOT NULL DEFAULT '';");
  }
  if (!userColNames.has('allowed_sections_json')) {
    db.exec("ALTER TABLE admin_users ADD COLUMN allowed_sections_json TEXT NOT NULL DEFAULT '[]';");
  }
  if (!userColNames.has('preferences_json')) {
    db.exec("ALTER TABLE admin_users ADD COLUMN preferences_json TEXT NOT NULL DEFAULT '{}';");
  }

  const sessCols = db.prepare('PRAGMA table_info(admin_sessions)').all();
  const sessColNames = new Set(sessCols.map((c) => c.name));
  if (!sessColNames.has('session_id')) {
    db.exec("ALTER TABLE admin_sessions ADD COLUMN session_id TEXT NOT NULL DEFAULT '';");
  }
  if (!sessColNames.has('ip_address')) {
    db.exec("ALTER TABLE admin_sessions ADD COLUMN ip_address TEXT NOT NULL DEFAULT '';");
  }
  if (!sessColNames.has('user_agent')) {
    db.exec("ALTER TABLE admin_sessions ADD COLUMN user_agent TEXT NOT NULL DEFAULT '';");
  }
  if (!sessColNames.has('last_active_at_ms')) {
    db.exec('ALTER TABLE admin_sessions ADD COLUMN last_active_at_ms INTEGER NOT NULL DEFAULT 0;');
  }

  const secCols = db.prepare('PRAGMA table_info(sections)').all();
  const secColNames = new Set(secCols.map((c) => c.name));
  if (!secColNames.has('allowed_publishers_json')) {
    db.exec("ALTER TABLE sections ADD COLUMN allowed_publishers_json TEXT NOT NULL DEFAULT '[]';");
  }
  if (!secColNames.has('allowed_editors_json')) {
    db.exec("ALTER TABLE sections ADD COLUMN allowed_editors_json TEXT NOT NULL DEFAULT '[]';");
  }
  if (!secColNames.has('alt_titles')) {
    db.exec("ALTER TABLE sections ADD COLUMN alt_titles TEXT NOT NULL DEFAULT '';");
  }

  const itemCols = db.prepare('PRAGMA table_info(library_items)').all();
  const itemColNames = new Set(itemCols.map((c) => c.name));
  if (!itemColNames.has('media_assets_json')) {
    db.exec("ALTER TABLE library_items ADD COLUMN media_assets_json TEXT NOT NULL DEFAULT '{}';");
  }
  if (!itemColNames.has('selected_video_path')) {
    db.exec("ALTER TABLE library_items ADD COLUMN selected_video_path TEXT NOT NULL DEFAULT '';");
  }
  if (!itemColNames.has('selected_subtitle_path')) {
    db.exec("ALTER TABLE library_items ADD COLUMN selected_subtitle_path TEXT NOT NULL DEFAULT '';");
  }
  if (!itemColNames.has('selected_poster_path')) {
    db.exec("ALTER TABLE library_items ADD COLUMN selected_poster_path TEXT NOT NULL DEFAULT '';");
  }
  if (!itemColNames.has('featured_order')) {
    db.exec('ALTER TABLE library_items ADD COLUMN featured_order INTEGER NOT NULL DEFAULT 0;');
  }
  if (!itemColNames.has('created_by_user_id')) {
    db.exec('ALTER TABLE library_items ADD COLUMN created_by_user_id INTEGER DEFAULT NULL;');
  }
  if (!itemColNames.has('category')) {
    db.exec("ALTER TABLE library_items ADD COLUMN category TEXT NOT NULL DEFAULT '';");
  }
  if (!itemColNames.has('release_year')) {
    db.exec('ALTER TABLE library_items ADD COLUMN release_year INTEGER DEFAULT NULL;');
  }
  if (!itemColNames.has('title_norm')) {
    db.exec("ALTER TABLE library_items ADD COLUMN title_norm TEXT NOT NULL DEFAULT '';");
  }
  if (!itemColNames.has('search_text_norm')) {
    db.exec("ALTER TABLE library_items ADD COLUMN search_text_norm TEXT NOT NULL DEFAULT '';");
  }
  if (!itemColNames.has('stream_speed_kbps')) {
    db.exec('ALTER TABLE library_items ADD COLUMN stream_speed_kbps INTEGER NOT NULL DEFAULT 0;');
  }
  if (!itemColNames.has('download_speed_kbps')) {
    db.exec('ALTER TABLE library_items ADD COLUMN download_speed_kbps INTEGER NOT NULL DEFAULT 0;');
  }
  if (!itemColNames.has('alt_titles')) {
    db.exec("ALTER TABLE library_items ADD COLUMN alt_titles TEXT NOT NULL DEFAULT '';");
  }
  if (!itemColNames.has('path_norm')) {
    db.exec("ALTER TABLE library_items ADD COLUMN path_norm TEXT NOT NULL DEFAULT '';");
  }

  // Backfill path_norm for any existing indexed rows missing it (fast one-time migration)
  try {
    const missingNormRows = db
      .prepare("SELECT id, full_path FROM library_items WHERE full_path != '' AND (path_norm IS NULL OR path_norm = '')")
      .all();
    if (missingNormRows.length > 0) {
      const updNorm = db.prepare('UPDATE library_items SET path_norm = ? WHERE id = ?');
      const backfillTx = db.transaction(() => {
        for (const r of missingNormRows) {
          const pn = normalizePathNorm(r.full_path);
          if (pn) updNorm.run(pn, r.id);
        }
      });
      backfillTx();
    }
  } catch (_pnErr) { /* non-fatal */ }

  const whCols = db.prepare('PRAGMA table_info(watch_history)').all();
  const whColNames = new Set(whCols.map((c) => c.name));
  if (!whColNames.has('owner_key')) {
    db.exec("ALTER TABLE watch_history ADD COLUMN owner_key TEXT NOT NULL DEFAULT '';");
  }

  // Performance indexes for fast large-library search, filtering, sorting, sessions, and report queries
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_sections_parent_hidden_sort ON sections(parent_id, is_hidden, sort_order, id);
    CREATE INDEX IF NOT EXISTS idx_sections_hidden_views ON sections(is_hidden, views DESC, id);
    CREATE INDEX IF NOT EXISTS idx_items_sec_parent_hidden_act ON library_items(section_id, parent_item_id, is_hidden, latest_activity_ms DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_items_parent_hidden_id ON library_items(parent_item_id, is_hidden, id DESC);
    CREATE INDEX IF NOT EXISTS idx_items_hidden_type_parent_views ON library_items(is_hidden, item_type, parent_item_id, views DESC);
    CREATE INDEX IF NOT EXISTS idx_items_sec_hidden_feat ON library_items(section_id, is_hidden, is_featured, featured_order);
    CREATE INDEX IF NOT EXISTS idx_items_featured_hidden ON library_items(is_hidden, is_featured, featured_order, id DESC);
    CREATE INDEX IF NOT EXISTS idx_items_sec_hidden_views ON library_items(section_id, is_hidden, views DESC);
    CREATE INDEX IF NOT EXISTS idx_live_active_views ON live_channels(is_active, views DESC);
    CREATE INDEX IF NOT EXISTS idx_items_hidden_section_year_cat ON library_items(is_hidden, section_id, release_year, category);
    CREATE INDEX IF NOT EXISTS idx_items_hidden_views ON library_items(is_hidden, views DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_items_hidden_activity ON library_items(is_hidden, latest_activity_ms DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_items_hidden_title_norm ON library_items(is_hidden, title_norm);
    CREATE INDEX IF NOT EXISTS idx_items_category ON library_items(category);
    CREATE INDEX IF NOT EXISTS idx_items_release_year ON library_items(release_year);
    CREATE INDEX IF NOT EXISTS idx_sections_hidden_name ON sections(is_hidden, name);
    CREATE INDEX IF NOT EXISTS idx_watch_history_owner_created ON watch_history(owner_key, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_watch_history_created ON watch_history(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_sessions_user_exp ON admin_sessions(user_id, expires_at_ms);
    CREATE INDEX IF NOT EXISTS idx_activity_logs_created ON activity_logs(created_at DESC);
    CREATE TABLE IF NOT EXISTS portal_themes (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      source_type TEXT NOT NULL DEFAULT 'zip',
      original_filename TEXT NOT NULL DEFAULT '',
      preview_image TEXT NOT NULL DEFAULT '',
      files_count INTEGER NOT NULL DEFAULT 1,
      size_bytes INTEGER NOT NULL DEFAULT 0,
      created_by TEXT NOT NULL DEFAULT 'الإدارة',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS promo_banner_slides (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL DEFAULT '',
      subtitle TEXT NOT NULL DEFAULT '',
      image_path TEXT NOT NULL,
      target_url TEXT NOT NULL DEFAULT '',
      sort_order INTEGER NOT NULL DEFAULT 0,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_by TEXT NOT NULL DEFAULT 'الإدارة',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_promo_banner_slides_order ON promo_banner_slides(is_active, sort_order ASC, id ASC);
    CREATE INDEX IF NOT EXISTS idx_portal_themes_created ON portal_themes(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_auth_logs_created_type ON auth_logs(created_at DESC, event_type);
    CREATE INDEX IF NOT EXISTS idx_notification_reads_viewer_notif ON notification_reads(viewer_key, notification_id);
    CREATE INDEX IF NOT EXISTS idx_ann_impressions_viewer ON announcement_impressions(viewer_key, announcement_id);
    CREATE INDEX IF NOT EXISTS idx_playback_device_desc ON playback_progress(device_id, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_news_items_active_id ON news_items(is_active, id DESC);
    CREATE INDEX IF NOT EXISTS idx_items_collage_lookup ON library_items(section_id, is_hidden, is_featured DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_sub_requests_status ON subscriber_requests(status, id DESC);
    CREATE INDEX IF NOT EXISTS idx_sub_reports_status ON subscriber_reports(status, id DESC);
    CREATE INDEX IF NOT EXISTS idx_sub_messages_read ON subscriber_messages(is_read, id DESC);
    CREATE INDEX IF NOT EXISTS idx_items_parent_path_norm_type ON library_items(parent_item_id, path_norm, item_type);
    CREATE INDEX IF NOT EXISTS idx_items_sec_parent_path_norm_type ON library_items(section_id, parent_item_id, path_norm, item_type);
    CREATE INDEX IF NOT EXISTS idx_items_path_norm ON library_items(path_norm);
  `);
  try { db.exec(`PRAGMA user_version = ${CURRENT_SCHEMA_VERSION};`); } catch (_e) { /* ignore */ }
  return true;
}

async function createDatabase(dbPath, sqlWasmPath) {
  if (!fs.existsSync(sqlWasmPath)) {
    throw new Error(`sql-wasm.wasm not found at ${sqlWasmPath}`);
  }
  const wasmBinary = fs.readFileSync(sqlWasmPath);
  const SQL = await initSqlJs({ wasmBinary });

  // Clean up any orphaned temporary DB file left behind after an abrupt Windows power loss/reboot
  const orphanTmpPath = `${dbPath}.tmp`;
  if (fs.existsSync(orphanTmpPath) && fs.existsSync(dbPath)) {
    try { fs.unlinkSync(orphanTmpPath); } catch (_e) { /* ignore */ }
  }

  const existedOnDisk = fs.existsSync(dbPath);
  let sqlDb;
  if (existedOnDisk) {
    const buf = fs.readFileSync(dbPath);
    sqlDb = new SQL.Database(new Uint8Array(buf));
  } else {
    sqlDb = new SQL.Database();
  }

  const db = new SqlJsAdapter(SQL, sqlDb, dbPath);
  // Remove stale WAL/SHM sidecars safely on startup so Windows file locks never linger
  db._removeWalSidecarsSync();
  const schemaChanged = ensureSchemaTables(db);
  if (!existedOnDisk || schemaChanged) {
    db.persist(true);
  } else {
    db._dirty = false;
  }
  return db;
}

function getSetting(db, key, fallback = '') {
  const row = db.prepare('SELECT value FROM app_settings WHERE key = ?').get(key);
  return row ? String(row.value) : fallback;
}

function setSetting(db, key, value) {
  const strVal = String(value);
  const existing = db.prepare('SELECT value FROM app_settings WHERE key = ?').get(key);
  if (existing && String(existing.value) === strVal) {
    return;
  }
  db.prepare(`
    INSERT INTO app_settings (key, value, updated_at)
    VALUES (?, ?, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')
  `).run(key, strVal);
}

function logActivity(db, actor, action, details = '', level = 'info') {
  try {
    const writeLog = db.transaction(() => {
      db.prepare(
        'INSERT INTO activity_logs (actor, action, details, level) VALUES (?, ?, ?, ?)'
      ).run(String(actor || 'system'), String(action || ''), String(details || ''), String(level || 'info'));
      // Keep log table tidy (latest 500 events)
      db.prepare(`
        DELETE FROM activity_logs
        WHERE id NOT IN (SELECT id FROM activity_logs ORDER BY id DESC LIMIT 500)
      `).run();
    });
    writeLog();
  } catch (_e) { /* ignore */ }
}

function logAuthEvent(db, {
  userId = null,
  username = '',
  displayName = '',
  role = '',
  eventType = 'login_success',
  ipAddress = '',
  userAgent = '',
  details = ''
} = {}) {
  try {
    db.prepare(`
      INSERT INTO auth_logs (user_id, username, display_name, role, event_type, ip_address, user_agent, details)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      Number.isInteger(userId) && userId > 0 ? userId : null,
      String(username || '').slice(0, 64),
      String(displayName || '').slice(0, 100),
      String(role || '').slice(0, 32),
      String(eventType || 'login_success').slice(0, 48),
      String(ipAddress || '').slice(0, 64),
      String(userAgent || '').slice(0, 220),
      String(details || '').slice(0, 300)
    );
    db.prepare(`
      DELETE FROM auth_logs
      WHERE id NOT IN (SELECT id FROM auth_logs ORDER BY id DESC LIMIT 2000)
    `).run();
  } catch (_e) { /* ignore */ }
}

function logWatchEvent(db, {
  itemId = null,
  sectionId = null,
  itemTitle = '',
  mediaType = 'video',
  actionType = 'view',
  clientIp = '',
  ownerKey = ''
} = {}) {
  try {
    const nowIso = new Date().toISOString();
    db.prepare(`
      INSERT INTO watch_history (item_id, section_id, item_title, media_type, action_type, client_ip, owner_key, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      Number.isInteger(itemId) ? itemId : null,
      Number.isInteger(sectionId) ? sectionId : null,
      String(itemTitle || '').slice(0, 180),
      String(mediaType || 'video').slice(0, 32),
      String(actionType || 'view').slice(0, 32),
      String(clientIp || '').slice(0, 64),
      String(ownerKey || '').slice(0, 64),
      nowIso
    );
    db.prepare(`
      DELETE FROM watch_history
      WHERE id NOT IN (SELECT id FROM watch_history ORDER BY id DESC LIMIT 2000)
    `).run();
  } catch (_e) { /* ignore */ }
}

// ============================================================================
// Phase 9+: Smart Arabic Search Normalization, Metadata Extraction & Favorites
// (Core normalization & tokenization imported from ./smart-search.js)
// ============================================================================

function extractReleaseYear(...candidates) {
  const currentMax = new Date().getFullYear() + 2;
  for (const raw of candidates) {
    const str = normalizeArabicDigits(String(raw || ''));
    if (!str) continue;
    const matches = str.match(/(?:^|[^\d])((?:19[2-9]\d|20[0-3]\d))(?:[^\d]|$)/g);
    if (!matches) continue;
    // Prefer the most recent plausible release year in this candidate string
    let best = null;
    for (const m of matches) {
      const digits = m.match(/(19[2-9]\d|20[0-3]\d)/);
      if (!digits) continue;
      const y = Number.parseInt(digits[1], 10);
      if (y >= 1920 && y <= currentMax) {
        if (best === null || y > best) best = y;
      }
    }
    if (best !== null) return best;
  }
  return null;
}

const CATEGORY_KEYWORD_RULES = [
  { label: 'أكشن', patterns: ['اكشن', 'action', 'قتال', 'حركه', 'حركة'] },
  { label: 'دراما', patterns: ['دراما', 'drama', 'اجتماعي', 'درامي'] },
  { label: 'كوميديا', patterns: ['كوميديا', 'كوميدي', 'comedy', 'مضحك'] },
  { label: 'رعب', patterns: ['رعب', 'horror', 'مرعب'] },
  { label: 'خيال علمي', patterns: ['خيال علمي', 'sci fi', 'scifi', 'science fiction', 'فضاء'] },
  { label: 'مغامرات', patterns: ['مغامرات', 'مغامره', 'مغامرة', 'adventure'] },
  { label: 'إثارة وتشويق', patterns: ['اثاره', 'تشويق', 'thriller', 'غموض', 'mystery'] },
  { label: 'رومانسي', patterns: ['رومانسي', 'رومانسيه', 'romance', 'حب'] },
  { label: 'جريمة', patterns: ['جريمه', 'crime', 'بوليسي', 'مافيا'] },
  { label: 'تاريخي', patterns: ['تاريخي', 'حربي', 'history', 'war', 'ملحمي'] },
  { label: 'وثائقي', patterns: ['وثائقي', 'documentary', 'توثيقي'] },
  { label: 'أنمي وكرتون', patterns: ['انمي', 'كرتون', 'انميشن', 'anime', 'animation', 'cartoon', 'اطفال'] },
  { label: 'عائلي', patterns: ['عائلي', 'family'] },
  { label: 'أفلام عربية', patterns: ['افلام عربي', 'افلام عربيه', 'عربي', 'مصري', 'خليجي', 'شامي'] },
  { label: 'أفلام أجنبية', patterns: ['افلام اجنبي', 'افلام اجنبيه', 'اجنبي', 'هوليود', 'hollywood'] },
  { label: 'أفلام هندية', patterns: ['هندي', 'افلام هنديه', 'بوليود', 'bollywood'] },
  { label: 'أفلام تركية', patterns: ['تركي', 'افلام تركيه'] },
  { label: 'مسلسلات', patterns: ['مسلسلات', 'مسلسل', 'series', 'season', 'موسم', 'حلقه'] },
  { label: 'تقنية وبرمجة', patterns: ['تقنيه', 'برمجه', 'تعليمي', 'شروحات', 'كمبيوتر', 'اندرويد'] },
  { label: 'مقالات', patterns: ['مقالات', 'مقاله', 'قراءه', 'كتب', 'ادب'] },
  { label: 'ألعاب', patterns: ['العاب', 'لعبه', 'games', 'gaming'] },
  { label: 'برامج وتطبيقات', patterns: ['برامج', 'تطبيقات', 'software', 'apps'] },
  { label: 'صوتيات', patterns: ['صوتيات', 'موسيقي', 'بودكاست', 'قران', 'اناشيد', 'audio'] }
];

function extractItemCategory({ explicitCategory = '', title = '', subtitle = '', description = '', relativePath = '', sectionName = '', sectionType = '', itemType = '' } = {}) {
  const cleanExplicit = String(explicitCategory || '').trim().slice(0, 60);
  if (cleanExplicit) return cleanExplicit;

  const haystack = normalizeArabicSearchText([title, subtitle, description, relativePath].filter(Boolean).join(' '));
  if (haystack) {
    for (const rule of CATEGORY_KEYWORD_RULES) {
      for (const pat of rule.patterns) {
        const normPat = normalizeArabicSearchText(pat);
        if (normPat && haystack.includes(normPat)) {
          return rule.label;
        }
      }
    }
  }

  const cleanSecName = String(sectionName || '').trim().slice(0, 60);
  if (cleanSecName) return cleanSecName;

  if (itemType === 'movie' || sectionType === 'movies') return 'أفلام';
  if (itemType === 'article' || sectionType === 'articles') return 'مقالات';
  if (itemType === 'audio' || sectionType === 'audio') return 'صوتيات';
  if (itemType === 'download' || itemType === 'file' || sectionType === 'downloads') return 'ملفات وبرامج';
  if (itemType === 'link') return 'روابط';
  return 'عام';
}

function buildItemSearchFields(itemRow, sectionRow = null) {
  const displayTitle = String(itemRow.custom_title || '').trim() || String(itemRow.title || '').trim();
  const sectionName = sectionRow ? String(sectionRow.name || '') : '';
  const sectionType = sectionRow ? String(sectionRow.section_type || '') : '';
  const altTitlesArr = parseAltTitles(itemRow.alt_titles || '');

  const explicitYear = itemRow.release_year !== undefined && itemRow.release_year !== null && String(itemRow.release_year).trim() !== ''
    ? Number.parseInt(itemRow.release_year, 10)
    : null;
  const validExplicitYear = Number.isInteger(explicitYear) && explicitYear >= 1920 && explicitYear <= (new Date().getFullYear() + 2)
    ? explicitYear
    : null;
  const releaseYear = validExplicitYear !== null
    ? validExplicitYear
    : extractReleaseYear(displayTitle, itemRow.title, itemRow.raw_name, itemRow.subtitle, itemRow.relative_path);

  const category = extractItemCategory({
    explicitCategory: itemRow.category || '',
    title: displayTitle,
    subtitle: itemRow.subtitle || '',
    description: itemRow.description || '',
    relativePath: itemRow.relative_path || '',
    sectionName,
    sectionType,
    itemType: itemRow.item_type || ''
  });

  const titleNorm = normalizeArabicSearchText([displayTitle, itemRow.title, itemRow.raw_name, ...altTitlesArr].filter(Boolean).join(' '));
  const metaNorm = normalizeArabicSearchText([category, releaseYear ? String(releaseYear) : '', sectionName, itemRow.subtitle].filter(Boolean).join(' '));
  const bodyNorm = normalizeArabicSearchText([itemRow.description, itemRow.relative_path].filter(Boolean).join(' '));
  const searchTextNorm = [titleNorm, metaNorm, bodyNorm].filter(Boolean).join(' ').slice(0, 1500);

  const tokenWeights = new Map();
  const addTokens = (text, w) => {
    for (const tok of tokenizeNormalizedText(text)) {
      const prev = tokenWeights.get(tok) || 0;
      if (w > prev) tokenWeights.set(tok, w);
    }
  };
  addTokens(titleNorm, 3);
  addTokens(metaNorm, 2);
  addTokens(bodyNorm, 1);

  // Also index compact, transliterated Arabic, and synonym alias tokens for fast B-tree lookup
  for (const enrichedTok of buildEnrichedIndexTokens([displayTitle, itemRow.title, itemRow.raw_name, ...altTitlesArr])) {
    const prev = tokenWeights.get(enrichedTok) || 0;
    if (2 > prev) tokenWeights.set(enrichedTok, 2);
  }

  return {
    category,
    release_year: releaseYear,
    title_norm: titleNorm.slice(0, 400),
    search_text_norm: searchTextNorm,
    tokenWeights
  };
}

function indexLibraryItemSearch(db, itemId, sectionRow = null) {
  const safeId = Number.parseInt(itemId, 10);
  if (!Number.isInteger(safeId) || safeId <= 0) return null;
  const item = db.prepare('SELECT * FROM library_items WHERE id = ?').get(safeId);
  if (!item) return null;
  const sec = sectionRow || db.prepare('SELECT id, name, section_type FROM sections WHERE id = ?').get(item.section_id);
  const fields = buildItemSearchFields(item, sec);

  db.prepare(`
    UPDATE library_items
    SET category = ?, release_year = ?, title_norm = ?, search_text_norm = ?
    WHERE id = ?
  `).run(fields.category, fields.release_year, fields.title_norm, fields.search_text_norm, safeId);

  db.prepare('DELETE FROM search_tokens WHERE item_id = ?').run(safeId);
  const insTok = db.prepare(
    'INSERT OR REPLACE INTO search_tokens (token, item_id, section_id, weight) VALUES (?, ?, ?, ?)'
  );
  for (const [tok, w] of fields.tokenWeights.entries()) {
    insTok.run(tok, safeId, item.section_id, w);
  }
  return fields;
}

function rebuildAllSearchIndexes(db, onlyMissing = false) {
  const startedAt = Date.now();
  const secMap = new Map();
  for (const s of db.prepare('SELECT id, name, section_type FROM sections').all()) {
    secMap.set(Number(s.id), s);
  }

  const rows = onlyMissing
    ? db.prepare("SELECT * FROM library_items WHERE search_text_norm = '' OR title_norm = '' OR category = ''").all()
    : db.prepare('SELECT * FROM library_items').all();

  if (rows.length === 0) {
    return { indexedCount: 0, durationMs: Date.now() - startedAt };
  }

  const updStmt = db.prepare(`
    UPDATE library_items
    SET category = ?, release_year = ?, title_norm = ?, search_text_norm = ?
    WHERE id = ?
  `);
  const delTokStmt = db.prepare('DELETE FROM search_tokens WHERE item_id = ?');
  const insTokStmt = db.prepare(
    'INSERT OR REPLACE INTO search_tokens (token, item_id, section_id, weight) VALUES (?, ?, ?, ?)'
  );

  const tx = db.transaction(() => {
    if (!onlyMissing) {
      db.prepare('DELETE FROM search_tokens').run();
    }
    for (const item of rows) {
      const sec = secMap.get(Number(item.section_id)) || null;
      const fields = buildItemSearchFields(item, sec);
      updStmt.run(fields.category, fields.release_year, fields.title_norm, fields.search_text_norm, item.id);
      if (onlyMissing) delTokStmt.run(item.id);
      for (const [tok, w] of fields.tokenWeights.entries()) {
        insTokStmt.run(tok, item.id, item.section_id, w);
      }
    }
  });
  tx();
  return { indexedCount: rows.length, durationMs: Date.now() - startedAt };
}

function toggleFavoriteItem(db, ownerKey, itemId, explicitState = null) {
  const safeOwner = String(ownerKey || '').trim().slice(0, 64);
  const safeItemId = Number.parseInt(itemId, 10);
  if (!safeOwner || !Number.isInteger(safeItemId) || safeItemId <= 0) {
    return { isFavorite: false, count: 0 };
  }
  const existing = db.prepare('SELECT item_id FROM user_favorites WHERE owner_key = ? AND item_id = ?').get(safeOwner, safeItemId);
  const targetFav = explicitState === null ? !existing : Boolean(explicitState);
  if (targetFav) {
    db.prepare(`
      INSERT INTO user_favorites (owner_key, item_id, created_at)
      VALUES (?, ?, datetime('now'))
      ON CONFLICT(owner_key, item_id) DO UPDATE SET created_at = datetime('now')
    `).run(safeOwner, safeItemId);
  } else {
    db.prepare('DELETE FROM user_favorites WHERE owner_key = ? AND item_id = ?').run(safeOwner, safeItemId);
  }
  const cntRow = db.prepare('SELECT COUNT(*) AS cnt FROM user_favorites WHERE owner_key = ?').get(safeOwner);
  return { isFavorite: targetFav, count: Number(cntRow?.cnt || 0) };
}

function getFavoriteItemIds(db, ownerKey) {
  const safeOwner = String(ownerKey || '').trim().slice(0, 64);
  if (!safeOwner) return new Set();
  const rows = db.prepare('SELECT item_id FROM user_favorites WHERE owner_key = ?').all(safeOwner);
  return new Set(rows.map((r) => Number(r.item_id)));
}

function isItemFavorited(db, ownerKey, itemId) {
  const safeOwner = String(ownerKey || '').trim().slice(0, 64);
  const safeItemId = Number.parseInt(itemId, 10);
  if (!safeOwner || !Number.isInteger(safeItemId) || safeItemId <= 0) return false;
  const row = db.prepare('SELECT 1 AS ok FROM user_favorites WHERE owner_key = ? AND item_id = ?').get(safeOwner, safeItemId);
  return Boolean(row);
}

function removeFavoriteItem(db, ownerKey, itemId) {
  const safeOwner = String(ownerKey || '').trim().slice(0, 64);
  const safeItemId = Number.parseInt(itemId, 10);
  if (!safeOwner || !Number.isInteger(safeItemId) || safeItemId <= 0) return;
  db.prepare('DELETE FROM user_favorites WHERE owner_key = ? AND item_id = ?').run(safeOwner, safeItemId);
}

function clearSectionScanErrors(db, sectionId) {
  try {
    if (Number.isInteger(sectionId)) {
      db.prepare('DELETE FROM scan_errors WHERE section_id = ?').run(sectionId);
    }
  } catch (_e) { /* ignore */ }
}

function clearAllScanErrors(db) {
  try {
    db.prepare('DELETE FROM scan_errors').run();
  } catch (_e) { /* ignore */ }
}

function recordScanError(db, { sectionId = null, sectionName = '', targetPath = '', errorCode = 'SCAN_ERROR', message = '' } = {}) {
  try {
    db.prepare(`
      INSERT INTO scan_errors (section_id, section_name, target_path, error_code, message)
      VALUES (?, ?, ?, ?, ?)
    `).run(
      Number.isInteger(sectionId) ? sectionId : null,
      String(sectionName || '').slice(0, 120),
      String(targetPath || '').slice(0, 500),
      String(errorCode || 'SCAN_ERROR').slice(0, 48),
      String(message || '').slice(0, 500)
    );
    db.prepare(`
      DELETE FROM scan_errors
      WHERE id NOT IN (SELECT id FROM scan_errors ORDER BY id DESC LIMIT 500)
    `).run();
  } catch (_e) { /* ignore */ }
}

function savePlaybackProgress(db, {
  deviceId,
  itemId,
  videoIndex = 0,
  subtitleIndex = -1,
  positionSeconds = 0,
  durationSeconds = 0,
  completed = false
}) {
  const safeDevice = String(deviceId || '').trim().slice(0, 64);
  const safeItemId = Number.parseInt(itemId, 10);
  if (!safeDevice || !Number.isInteger(safeItemId) || safeItemId <= 0) return null;

  const safeVidIdx = Math.max(0, Math.min(500, Number.parseInt(videoIndex, 10) || 0));
  const safeSubIdx = Number.isInteger(Number(subtitleIndex))
    ? Math.max(-1, Math.min(500, Number.parseInt(subtitleIndex, 10)))
    : -1;
  const safeDur = Math.max(0, Math.min(86400, Number(durationSeconds) || 0));
  let safePos = Math.max(0, Math.min(86400, Number(positionSeconds) || 0));
  if (safeDur > 0 && safePos > safeDur) safePos = safeDur;

  const isDone = Boolean(completed) || (safeDur > 30 && safePos / safeDur >= 0.96);
  const storedPos = isDone ? 0 : Number(safePos.toFixed(2));

  const nowIso = new Date().toISOString();
  db.prepare(`
    INSERT INTO playback_progress (
      device_id, item_id, video_index, subtitle_index,
      position_seconds, duration_seconds, completed, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(device_id, item_id) DO UPDATE SET
      video_index = excluded.video_index,
      subtitle_index = excluded.subtitle_index,
      position_seconds = excluded.position_seconds,
      duration_seconds = excluded.duration_seconds,
      completed = excluded.completed,
      updated_at = excluded.updated_at
  `).run(
    safeDevice,
    safeItemId,
    safeVidIdx,
    safeSubIdx,
    storedPos,
    Number(safeDur.toFixed(2)),
    isDone ? 1 : 0,
    nowIso
  );

  return getPlaybackProgress(db, safeDevice, safeItemId);
}

function formatPlaybackRow(row) {
  if (!row) return null;
  const pos = Number(row.position_seconds || 0);
  const dur = Number(row.duration_seconds || 0);
  const percent = dur > 0 ? Math.min(100, Math.max(0, Math.round((pos / dur) * 100))) : 0;
  return {
    itemId: Number(row.item_id),
    videoIndex: Number(row.video_index || 0),
    subtitleIndex: Number(row.subtitle_index ?? -1),
    positionSeconds: pos,
    durationSeconds: dur,
    percent,
    completed: Boolean(row.completed),
    updatedAt: row.updated_at || ''
  };
}

function getPlaybackProgress(db, deviceId, itemId) {
  const safeDevice = String(deviceId || '').trim().slice(0, 64);
  const safeItemId = Number.parseInt(itemId, 10);
  if (!safeDevice || !Number.isInteger(safeItemId) || safeItemId <= 0) return null;
  const row = db.prepare(`
    SELECT item_id, video_index, subtitle_index, position_seconds, duration_seconds, completed, updated_at
    FROM playback_progress
    WHERE device_id = ? AND item_id = ?
  `).get(safeDevice, safeItemId);
  return formatPlaybackRow(row);
}

function getDevicePlaybackProgressMap(db, deviceId, limit = 300) {
  const safeDevice = String(deviceId || '').trim().slice(0, 64);
  if (!safeDevice) return {};
  const safeLimit = Math.max(1, Math.min(500, Number.parseInt(limit, 10) || 300));
  const rows = db.prepare(`
    SELECT item_id, video_index, subtitle_index, position_seconds, duration_seconds, completed, updated_at
    FROM playback_progress
    WHERE device_id = ?
    ORDER BY updated_at DESC
    LIMIT ?
  `).all(safeDevice, safeLimit);

  const map = {};
  for (const row of rows) {
    const formatted = formatPlaybackRow(row);
    if (formatted) map[String(formatted.itemId)] = formatted;
  }
  return map;
}

function deletePlaybackProgress(db, deviceId, itemId) {
  const safeDevice = String(deviceId || '').trim().slice(0, 64);
  const safeItemId = Number.parseInt(itemId, 10);
  if (!safeDevice || !Number.isInteger(safeItemId) || safeItemId <= 0) return;
  db.prepare('DELETE FROM playback_progress WHERE device_id = ? AND item_id = ?').run(safeDevice, safeItemId);
}

function ensureDefaultSettings(db) {
  const defaults = {
    site_name: 'استراحة الكامل',
    site_subtitle: 'المكتبة',
    server_host: '10.10.10.10',
    server_bind_host: '10.10.10.10',
    server_port: '3000',
    default_theme: 'dark',
    active_theme_id: 'default',
    accent_color: '#00d2ff',
    new_badge_days: '7',
    show_live_button: '1',
    show_app_promo_card: '1',
    show_app_hero_cta: '1',
    show_app_wide_banner: '1',
    app_promo_url: '',
    show_promo_banner_slider: '1',
    promo_banner_interval_sec: '5',
    promo_banner_lines_json: '',
    show_new_badge: '1',
    show_views_counter: '1',
    enable_speed_limit: '0',
    global_view_speed_kbps: '0',
    global_download_speed_kbps: '0',
    global_allow_downloads: '1',
    download_pause_schedule_enabled: '0',
    download_pause_schedule_days: '0,1,2,3,4,5,6',
    download_pause_schedule_start: '20:00',
    download_pause_schedule_end: '23:59',
    download_pause_schedule_timezone: 'local',
    allowed_download_extensions: require('./media-files').DEFAULT_ALLOWED_DOWNLOAD_EXTENSIONS.join(','),
    chat_enabled: '1',
    chat_allow_guests: '1',
    chat_max_message_length: '600',
    chat_rate_limit_max: '5',
    chat_rate_limit_window_sec: '10',
    chat_duplicate_cooldown_sec: '15',
    notifications_enabled: '1',
    notify_on_new_content: '1',
    notify_on_auto_scan: '1',
    popups_enabled: '1',
    popup_default_cooldown_minutes: '1440',
    popup_default_max_shows: '1',
    notifications_retention_limit: '200',
    auto_scan_interval_minutes: '0',
    system_version: '2.1.0',
    instance_key: `ALKAMEL-${crypto.randomBytes(4).toString('hex').toUpperCase()}`,
    terms_text:
      'مرحباً بك في منصة «استراحة الكامل» المحلية.\n\n1. هذه المكتبة مقدّمة حصرياً لمشتركي الشبكة المحلية لتسهيل الوصول إلى الوسائط والبرامج والمقالات دون استهلاك رصيد الإنترنت.\n2. يُرجى احترام سرعة الشبكة وعدم تشغيل عدد مفرط من التنزيلات المتزامنة.\n3. يمكنك إرسال طلبات المحتوى أو التبليغ عن أي ملف لا يعمل مباشرة من خلال أدوات الاستراحة، وسيتولى فريق إدارة استراحة الكامل معالجتها.',
    team_text:
      'فريق إدارة وتشغيل استراحة الكامل:\n• الإدارة العامة وتطوير المنصة: فريق استراحة الكامل\n• أرشفة وتنظيم الأقسام والمحتوى: قسم التحرير والمكتبة\n• الدعم الفني للشبكة المحلية: قسم السيرفر والشبكات'
  };

  const applyDefaultsTx = db.transaction(() => {
    for (const [k, v] of Object.entries(defaults)) {
      const exists = db.prepare('SELECT key, value FROM app_settings WHERE key = ?').get(k);
      if (!exists) {
        setSetting(db, k, v);
      } else if (k === 'allowed_download_extensions') {
        const curVal = String(exists.value || '').trim();
        const tokens = curVal.split(/[\s,;،]+/).map((s) => s.trim().toLowerCase()).filter(Boolean);
        const tokenSet = new Set(tokens);
        const looksLikeLegacyDefault =
          tokenSet.has('.mp4') &&
          tokenSet.has('.mkv') &&
          tokenSet.has('.avi') &&
          tokenSet.has('.mpeg') &&
          tokenSet.has('.3gp') &&
          tokenSet.has('.srt') &&
          tokenSet.has('.vtt');
        if (looksLikeLegacyDefault && (!tokenSet.has('.rm') || !tokenSet.has('.rmvb'))) {
          const merged = [...tokens];
          if (!tokenSet.has('.rm')) merged.push('.rm');
          if (!tokenSet.has('.rmvb')) merged.push('.rmvb');
          setSetting(db, k, merged.join(','));
        }
      }
    }
  });
  applyDefaultsTx();
}

function createAdminSession(db, userId, remember = true, meta = {}) {
  const token = crypto.randomBytes(32).toString('hex');
  const sessionId = `sess_${crypto.randomBytes(8).toString('hex')}`;
  const now = Date.now();
  const ttl = remember ? SESSION_TTL_MS : 12 * 60 * 60 * 1000;
  const ipAddress = String(meta?.ipAddress || '').slice(0, 64);
  const userAgent = String(meta?.userAgent || '').slice(0, 220);

  // Clean up expired sessions opportunistically
  try {
    db.prepare('DELETE FROM admin_sessions WHERE expires_at_ms < ?').run(now);
  } catch (_e) { /* ignore */ }

  db.prepare(`
    INSERT INTO admin_sessions (
      token, session_id, user_id, remember, ip_address, user_agent, created_at_ms, last_active_at_ms, expires_at_ms
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(token, sessionId, userId, remember ? 1 : 0, ipAddress, userAgent, now, now, now + ttl);
  return token;
}

function validateAdminSession(db, token) {
  if (!token) return null;
  const row = db.prepare(`
    SELECT
      s.token, s.session_id, s.expires_at_ms, s.remember, s.last_active_at_ms,
      u.id, u.username, u.display_name, u.avatar_path, u.role, u.permissions_json,
      u.allowed_sections_json, u.preferences_json, u.is_active, u.last_login_at
    FROM admin_sessions s
    INNER JOIN admin_users u ON u.id = s.user_id
    WHERE s.token = ?
  `).get(token);

  if (!row || !row.is_active) return null;
  const now = Date.now();
  if (now > Number(row.expires_at_ms || 0)) {
    db.prepare('DELETE FROM admin_sessions WHERE token = ?').run(token);
    return null;
  }

  // Throttle session last_active updates (at most once per 60s) to avoid write churn
  if (now - Number(row.last_active_at_ms || 0) > 60000) {
    try {
      db.prepare('UPDATE admin_sessions SET last_active_at_ms = ? WHERE token = ?').run(now, token);
    } catch (_e) { /* ignore */ }
  }

  const permissions = getRolePermissions(row.role, row.permissions_json);
  const avatarPath = String(row.avatar_path || '').trim();
  const userObj = {
    id: Number(row.id),
    username: row.username,
    displayName: row.display_name || row.username,
    avatarPath,
    avatarUrl: avatarPath ? `/uploads/avatars/${encodeURIComponent(avatarPath)}` : '',
    role: row.role,
    permissions,
    allowedSectionIds: parseAllowedSectionIds(row.allowed_sections_json),
    preferences: parseUserPreferences(row.preferences_json),
    isActive: Boolean(row.is_active),
    lastLoginAt: row.last_login_at || null,
    sessionId: row.session_id || ''
  };
  userObj.canAccessAdmin = canAccessAdminPanel(userObj);
  return userObj;
}

module.exports = {
  ROLE_PERMISSIONS,
  ALL_PERMISSION_KEYS,
  DEFAULT_USER_PREFERENCES,
  isRootAdminRole,
  getRolePermissions,
  hasPermission,
  canAccessAdminPanel,
  parseAllowedSectionIds,
  sanitizeUserPreferences,
  parseUserPreferences,
  parseSectionAcl,
  matchesSectionAcl,
  canUserPublishInSection,
  canUserEditInSection,
  createDatabase,
  hashPassword,
  verifyPassword,
  getSetting,
  setSetting,
  logActivity,
  logAuthEvent,
  logWatchEvent,
  normalizeArabicDigits,
  normalizeArabicSearchText,
  normalizePathNorm,
  extractReleaseYear,
  extractItemCategory,
  tokenizeNormalizedText,
  buildItemSearchFields,
  indexLibraryItemSearch,
  rebuildAllSearchIndexes,
  toggleFavoriteItem,
  getFavoriteItemIds,
  isItemFavorited,
  removeFavoriteItem,
  clearSectionScanErrors,
  clearAllScanErrors,
  recordScanError,
  savePlaybackProgress,
  getPlaybackProgress,
  getDevicePlaybackProgressMap,
  deletePlaybackProgress,
  ensureDefaultSettings,
  createAdminSession,
  validateAdminSession
};
