'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { getSetting } = require('./db');

// ============================================================================
// Phase 13: Executive Control Dashboard, Real Analytics & Report Export Engine
// ============================================================================

const VALID_PERIODS = new Set(['day', 'week', 'month']);
const VALID_FORMATS = new Set(['json', 'csv', 'html']);

const PERIOD_LABELS = {
  day: 'يومي (آخر 24 ساعة)',
  week: 'أسبوعي (آخر 7 أيام)',
  month: 'شهري (آخر 30 يوماً)'
};

function normalizePeriod(raw) {
  const val = String(raw || 'week').trim().toLowerCase();
  return VALID_PERIODS.has(val) ? val : 'week';
}

function normalizeFormat(raw) {
  const val = String(raw || 'json').trim().toLowerCase();
  return VALID_FORMATS.has(val) ? val : 'json';
}

function formatBytes(bytes) {
  const n = Number(bytes || 0);
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let val = n;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return `${val >= 100 || idx === 0 ? val.toFixed(0) : val.toFixed(1)} ${units[idx]}`;
}

/**
 * Neutralizes spreadsheet formula injection (=, +, -, @, tab, CR) and safely quotes CSV fields.
 */
function sanitizeCsvCell(raw) {
  let str = raw === null || raw === undefined ? '' : String(raw);
  str = str.replace(/\r\n/g, ' ').replace(/[\r\n]/g, ' ');
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  if (/[",]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function escapeHtml(raw) {
  return String(raw === null || raw === undefined ? '' : raw)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function parseSqlDateMs(str) {
  const clean = String(str || '').trim();
  if (!clean) return 0;
  // SQLite datetime('now') produces "YYYY-MM-DD HH:MM:SS" in UTC
  const iso = clean.includes('T') ? clean : `${clean.replace(' ', 'T')}Z`;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

function formatSqlUtc(date) {
  return date.toISOString().slice(0, 19).replace('T', ' ');
}

function calculateDirectorySize(dirPath, maxDepth = 4) {
  let bytes = 0;
  let files = 0;
  if (!dirPath || !fs.existsSync(dirPath)) return { bytes, files };

  const base = path.resolve(dirPath);
  function walk(curr, depth) {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = fs.readdirSync(curr, { withFileTypes: true });
    } catch (_e) {
      return;
    }
    for (const entry of entries) {
      const full = path.resolve(curr, entry.name);
      if (!full.startsWith(base + path.sep)) continue;
      let st;
      try {
        st = fs.lstatSync(full);
      } catch (_e) {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        walk(full, depth + 1);
      } else if (st.isFile()) {
        bytes += st.size;
        files += 1;
      }
    }
  }
  walk(base, 0);
  return { bytes, files };
}

function getDiskSpaceInfo(targetPath) {
  try {
    if (typeof fs.statfsSync === 'function') {
      const checkPath = targetPath && fs.existsSync(targetPath) ? targetPath : process.cwd();
      const stats = fs.statfsSync(checkPath);
      const blockSize = Number(stats.bsize || 4096);
      const totalBytes = Number(stats.blocks || 0) * blockSize;
      const freeBytes = Number(stats.bavail || stats.bfree || 0) * blockSize;
      const usedBytes = Math.max(0, totalBytes - freeBytes);
      const usedPercent = totalBytes > 0 ? Number(((usedBytes / totalBytes) * 100).toFixed(1)) : 0;
      return {
        available: totalBytes > 0,
        totalBytes,
        usedBytes,
        freeBytes,
        usedPercent,
        totalFormatted: formatBytes(totalBytes),
        usedFormatted: formatBytes(usedBytes),
        freeFormatted: formatBytes(freeBytes)
      };
    }
  } catch (_e) { /* fallback below */ }
  return {
    available: false,
    totalBytes: 0,
    usedBytes: 0,
    freeBytes: 0,
    usedPercent: 0,
    totalFormatted: 'غير متاح',
    usedFormatted: 'غير متاح',
    freeFormatted: 'غير متاح'
  };
}

function readServerErrorLogs(logsDir, limit = 80) {
  const out = [];
  if (!logsDir || !fs.existsSync(logsDir)) return out;
  const baseDir = path.resolve(logsDir);
  let files = [];
  try {
    files = fs.readdirSync(baseDir)
      .filter((name) => /^error-\d{4}-\d{2}-\d{2}\.log(\.\d+)?$/.test(name))
      .sort()
      .reverse()
      .slice(0, 5);
  } catch (_e) {
    return out;
  }

  for (const name of files) {
    const full = path.resolve(baseDir, name);
    if (!full.startsWith(baseDir + path.sep)) continue;
    let raw = '';
    try {
      const st = fs.statSync(full);
      if (st.size > 2 * 1024 * 1024) {
        // Read only last 256 KB of huge log files to keep memory tiny
        const fd = fs.openSync(full, 'r');
        const readLen = Math.min(st.size, 256 * 1024);
        const buf = Buffer.alloc(readLen);
        fs.readSync(fd, buf, 0, readLen, st.size - readLen);
        fs.closeSync(fd);
        raw = buf.toString('utf8');
      } else {
        raw = fs.readFileSync(full, 'utf8');
      }
    } catch (_e) {
      continue;
    }
    const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0).reverse();
    for (const line of lines) {
      const m = line.match(/^\[([^\]]+)\]\s+\[([^\]]+)\]\s+(.+)$/);
      const timestamp = m ? m[1] : '';
      const level = m ? m[2] : 'ERROR';
      const rest = m ? m[3] : line;
      const pipeIdx = rest.indexOf(' | ');
      const message = pipeIdx >= 0 ? rest.slice(0, pipeIdx).trim() : rest.trim();
      const details = pipeIdx >= 0 ? rest.slice(pipeIdx + 3).trim().slice(0, 260) : '';
      out.push({
        source: 'server',
        level,
        code: level === 'SECURITY' ? 'SECURITY_BLOCK' : 'SERVER_ERROR',
        message: message.slice(0, 240),
        details,
        target: name,
        createdAt: timestamp,
        createdAtMs: Date.parse(timestamp) || 0
      });
      if (out.length >= limit) return out;
    }
  }
  return out;
}

function buildTimeBuckets(period, nowMs = Date.now()) {
  const buckets = [];
  if (period === 'day') {
    // 24 hourly buckets ending at current hour
    const endHour = new Date(nowMs);
    endHour.setUTCMinutes(0, 0, 0);
    for (let i = 23; i >= 0; i -= 1) {
      const d = new Date(endHour.getTime() - i * 3600 * 1000);
      const key = d.toISOString().slice(0, 13); // YYYY-MM-DDTHH
      const label = `${String(d.getHours()).padStart(2, '0')}:00`;
      buckets.push({ key, label, views: 0, downloads: 0, adminOps: 0, logins: 0, newItems: 0, chatMessages: 0 });
    }
    const sinceDate = new Date(endHour.getTime() - 23 * 3600 * 1000);
    return { buckets, sinceSql: formatSqlUtc(sinceDate), sinceMs: sinceDate.getTime() };
  }

  const daysCount = period === 'month' ? 30 : 7;
  const endDay = new Date(nowMs);
  endDay.setUTCHours(0, 0, 0, 0);
  for (let i = daysCount - 1; i >= 0; i -= 1) {
    const d = new Date(endDay.getTime() - i * 86400 * 1000);
    const key = d.toISOString().slice(0, 10); // YYYY-MM-DD
    const label = `${d.getUTCDate()}/${d.getUTCMonth() + 1}`;
    buckets.push({ key, label, views: 0, downloads: 0, adminOps: 0, logins: 0, newItems: 0, chatMessages: 0 });
  }
  const sinceDate = new Date(endDay.getTime() - (daysCount - 1) * 86400 * 1000);
  return { buckets, sinceSql: formatSqlUtc(sinceDate), sinceMs: sinceDate.getTime() };
}

function createReportsService({
  getDb,
  getRuntimeState,
  getActiveDevices,
  getOnlineChatUsers,
  getLogStats,
  getLogsDir,
  uploadsDir,
  getBackupsDir,
  getDbPath,
  moviesRootPath,
  defaultMoviesScanPath,
  listBackups
}) {
  function db() {
    return getDb();
  }

  function getUsersSummary() {
    const database = db();
    const nowMs = Date.now();
    const totalRow = database.prepare(`
      SELECT
        COUNT(*) AS totalUsers,
        SUM(CASE WHEN is_active = 1 THEN 1 ELSE 0 END) AS activeUsers,
        SUM(CASE WHEN is_active = 0 THEN 1 ELSE 0 END) AS disabledUsers,
        SUM(CASE WHEN role = 'admin' THEN 1 ELSE 0 END) AS admins,
        SUM(CASE WHEN role = 'moderator' THEN 1 ELSE 0 END) AS moderators,
        SUM(CASE WHEN role = 'editor' THEN 1 ELSE 0 END) AS editors,
        SUM(CASE WHEN role = 'user' THEN 1 ELSE 0 END) AS members
      FROM admin_users
    `).get();

    const onlineChat = typeof getOnlineChatUsers === 'function' ? getOnlineChatUsers() : [];
    const onlineUserIds = new Set(onlineChat.filter((u) => u.userId).map((u) => Number(u.userId)));

    const activeSessionsRows = database.prepare(`
      SELECT user_id, COUNT(*) AS session_count, MAX(last_active_at_ms) AS max_active_ms, MAX(ip_address) AS last_ip
      FROM admin_sessions
      WHERE expires_at_ms > ?
      GROUP BY user_id
    `).all(nowMs);
    const sessionMap = new Map();
    for (const s of activeSessionsRows) {
      sessionMap.set(Number(s.user_id), {
        sessionCount: Number(s.session_count || 0),
        lastActiveMs: Number(s.max_active_ms || 0),
        lastIp: s.last_ip || ''
      });
    }

    const recentUsersRows = database.prepare(`
      SELECT id, username, display_name, role, is_active, last_login_at, created_at
      FROM admin_users
      ORDER BY CASE WHEN last_login_at IS NULL THEN 1 ELSE 0 END ASC, last_login_at DESC, id DESC
      LIMIT 12
    `).all();

    const recentActiveUsers = recentUsersRows.map((u) => {
      const uid = Number(u.id);
      const sess = sessionMap.get(uid);
      const lastLoginMs = parseSqlDateMs(u.last_login_at);
      const lastActivityMs = Math.max(lastLoginMs, sess ? sess.lastActiveMs : 0);
      const isOnline = onlineUserIds.has(uid) || (sess && sess.lastActiveMs > nowMs - 5 * 60 * 1000);
      return {
        id: uid,
        username: u.username,
        displayName: u.display_name || u.username,
        role: u.role,
        isActive: Boolean(u.is_active),
        isOnline: Boolean(isOnline),
        activeSessions: sess ? sess.sessionCount : 0,
        lastIp: sess ? sess.lastIp : '',
        lastLoginAt: u.last_login_at || '',
        lastActivityMs
      };
    }).sort((a, b) => Number(b.isOnline) - Number(a.isOnline) || b.lastActivityMs - a.lastActivityMs);

    return {
      totalUsers: Number(totalRow?.totalUsers || 0),
      activeUsers: Number(totalRow?.activeUsers || 0),
      disabledUsers: Number(totalRow?.disabledUsers || 0),
      byRole: {
        admin: Number(totalRow?.admins || 0),
        moderator: Number(totalRow?.moderators || 0),
        editor: Number(totalRow?.editors || 0),
        user: Number(totalRow?.members || 0)
      },
      onlineUsersCount: recentActiveUsers.filter((u) => u.isOnline).length,
      recentActiveUsers
    };
  }

  function getConnectedDevicesSummary() {
    const database = db();
    const nowMs = Date.now();
    const httpDevices = typeof getActiveDevices === 'function' ? getActiveDevices(nowMs) : [];
    const wsUsers = typeof getOnlineChatUsers === 'function' ? getOnlineChatUsers() : [];
    const sessionRows = database.prepare(`
      SELECT s.session_id, s.ip_address, s.user_agent, s.last_active_at_ms, u.username, u.display_name, u.role
      FROM admin_sessions s
      JOIN admin_users u ON u.id = s.user_id
      WHERE s.expires_at_ms > ?
      ORDER BY s.last_active_at_ms DESC
      LIMIT 50
    `).all(nowMs);

    const merged = new Map();
    for (const dev of httpDevices) {
      merged.set(dev.deviceKey, {
        deviceKey: dev.deviceKey,
        ip: dev.ip || '',
        deviceLabel: dev.deviceLabel || 'جهاز شبكة محلية',
        username: dev.username || '',
        source: 'http',
        lastPath: dev.lastPath || '/',
        lastSeenMs: Number(dev.lastSeenMs || nowMs)
      });
    }

    for (const s of sessionRows) {
      const key = `sess:${s.ip_address || 'lan'}:${String(s.user_agent || '').slice(0, 40)}`;
      if (!merged.has(key)) {
        // Also merge if same IP + same username already tracked via HTTP
        const existingSame = Array.from(merged.values()).find(
          (d) => d.ip === (s.ip_address || '') && (d.username === s.username || !d.username)
        );
        if (existingSame) {
          existingSame.username = existingSame.username || s.display_name || s.username;
          existingSame.lastSeenMs = Math.max(existingSame.lastSeenMs, Number(s.last_active_at_ms || 0));
        } else {
          merged.set(key, {
            deviceKey: key,
            ip: s.ip_address || '127.0.0.1',
            deviceLabel: classifyUserAgent(s.user_agent),
            username: s.display_name || s.username,
            source: 'session',
            lastPath: '/',
            lastSeenMs: Number(s.last_active_at_ms || nowMs)
          });
        }
      }
    }

    for (const w of wsUsers) {
      const key = `ws:${w.participantKey}`;
      const existingByName = Array.from(merged.values()).find((d) => d.username && d.username === w.nickname);
      if (existingByName) {
        existingByName.source = 'websocket+http';
        existingByName.lastSeenMs = Math.max(existingByName.lastSeenMs, nowMs);
      } else {
        merged.set(key, {
          deviceKey: key,
          ip: 'LAN-WS',
          deviceLabel: 'متصل عبر WebSocket',
          username: w.nickname || 'زائر',
          source: 'websocket',
          lastPath: '/ws/chat',
          lastSeenMs: nowMs
        });
      }
    }

    const devices = Array.from(merged.values())
      .sort((a, b) => b.lastSeenMs - a.lastSeenMs)
      .slice(0, 40);

    return {
      connectedDevicesCount: devices.length,
      httpActiveCount: httpDevices.length,
      wsOnlineCount: wsUsers.length,
      activeSessionsCount: sessionRows.length,
      devices
    };
  }

  function getMoviesAndFilesSummary() {
    const database = db();
    const sec = database.prepare(`
      SELECT
        COUNT(*) AS totalSections,
        SUM(CASE WHEN parent_id IS NULL THEN 1 ELSE 0 END) AS mainSections,
        SUM(CASE WHEN parent_id IS NOT NULL THEN 1 ELSE 0 END) AS subSections,
        SUM(CASE WHEN is_hidden = 1 THEN 1 ELSE 0 END) AS hiddenSections,
        COALESCE(SUM(views), 0) AS sectionViews
      FROM sections
    `).get();

    const items = database.prepare(`
      SELECT
        COUNT(*) AS totalItems,
        SUM(CASE WHEN item_type = 'movie' THEN 1 ELSE 0 END) AS totalMovies,
        SUM(CASE WHEN item_type = 'video' THEN 1 ELSE 0 END) AS totalVideos,
        SUM(CASE WHEN item_type = 'folder' THEN 1 ELSE 0 END) AS totalFolders,
        SUM(CASE WHEN item_type = 'download' THEN 1 ELSE 0 END) AS totalDownloads,
        SUM(CASE WHEN item_type = 'image' THEN 1 ELSE 0 END) AS totalImages,
        SUM(CASE WHEN item_type = 'audio' THEN 1 ELSE 0 END) AS totalAudio,
        SUM(CASE WHEN item_type = 'article' THEN 1 ELSE 0 END) AS totalArticles,
        SUM(CASE WHEN item_type = 'link' THEN 1 ELSE 0 END) AS totalLinks,
        SUM(CASE WHEN item_type != 'folder' THEN 1 ELSE 0 END) AS totalFiles,
        SUM(CASE WHEN source_type = 'manual' THEN 1 ELSE 0 END) AS manualItems,
        SUM(CASE WHEN is_featured = 1 THEN 1 ELSE 0 END) AS featuredItems,
        SUM(CASE WHEN is_exclusive = 1 THEN 1 ELSE 0 END) AS exclusiveItems,
        COALESCE(SUM(views), 0) AS itemViews,
        COALESCE(SUM(file_size), 0) AS indexedBytes
      FROM library_items
    `).get();

    return {
      totalSections: Number(sec?.totalSections || 0),
      mainSections: Number(sec?.mainSections || 0),
      subSections: Number(sec?.subSections || 0),
      hiddenSections: Number(sec?.hiddenSections || 0),
      sectionViews: Number(sec?.sectionViews || 0),
      totalItems: Number(items?.totalItems || 0),
      totalMovies: Number(items?.totalMovies || 0),
      totalVideos: Number(items?.totalVideos || 0),
      totalFolders: Number(items?.totalFolders || 0),
      totalDownloads: Number(items?.totalDownloads || 0),
      totalImages: Number(items?.totalImages || 0),
      totalAudio: Number(items?.totalAudio || 0),
      totalArticles: Number(items?.totalArticles || 0),
      totalLinks: Number(items?.totalLinks || 0),
      totalFiles: Number(items?.totalFiles || 0),
      manualItems: Number(items?.manualItems || 0),
      featuredItems: Number(items?.featuredItems || 0),
      exclusiveItems: Number(items?.exclusiveItems || 0),
      itemViews: Number(items?.itemViews || 0),
      indexedBytes: Number(items?.indexedBytes || 0),
      indexedSizeFormatted: formatBytes(items?.indexedBytes || 0)
    };
  }

  function getViewsAndTopMovies(limit = 10) {
    const database = db();
    const safeLimit = Math.max(1, Math.min(30, Number.parseInt(limit, 10) || 10));
    const histTotals = database.prepare(`
      SELECT
        COUNT(*) AS totalEvents,
        SUM(CASE WHEN action_type = 'download' THEN 1 ELSE 0 END) AS totalDownloadEvents,
        SUM(CASE WHEN action_type != 'download' THEN 1 ELSE 0 END) AS totalWatchEvents
      FROM watch_history
    `).get();

    let topRows = database.prepare(`
      SELECT li.id, li.title, li.custom_title, li.item_type, li.views, li.file_size, li.release_year, li.category,
             s.name AS section_name
      FROM library_items li
      LEFT JOIN sections s ON s.id = li.section_id
      WHERE li.item_type IN ('movie', 'video')
      ORDER BY li.views DESC, li.id DESC
      LIMIT ?
    `).all(safeLimit);

    if (topRows.length === 0) {
      topRows = database.prepare(`
        SELECT li.id, li.title, li.custom_title, li.item_type, li.views, li.file_size, li.release_year, li.category,
               s.name AS section_name
        FROM library_items li
        LEFT JOIN sections s ON s.id = li.section_id
        WHERE li.item_type != 'folder'
        ORDER BY li.views DESC, li.id DESC
        LIMIT ?
      `).all(safeLimit);
    }

    const topMovies = topRows.map((r) => ({
      id: Number(r.id),
      title: r.custom_title || r.title,
      itemType: r.item_type,
      sectionName: r.section_name || 'عام',
      views: Number(r.views || 0),
      year: r.release_year ? Number(r.release_year) : null,
      category: r.category || '',
      fileSize: Number(r.file_size || 0),
      sizeFormatted: formatBytes(r.file_size || 0)
    }));

    return {
      watchEventsTotal: Number(histTotals?.totalWatchEvents || 0),
      downloadEventsTotal: Number(histTotals?.totalDownloadEvents || 0),
      topMovies
    };
  }

  function getStorageSummary() {
    const database = db();
    const dbPath = typeof getDbPath === 'function' ? getDbPath() : '';
    const backupsDir = typeof getBackupsDir === 'function' ? getBackupsDir() : '';
    const logsDir = typeof getLogsDir === 'function' ? getLogsDir() : '';

    const dbBytes = dbPath && fs.existsSync(dbPath) ? fs.statSync(dbPath).size : 0;
    const uploadsInfo = calculateDirectorySize(uploadsDir, 3);
    const backupsInfo = calculateDirectorySize(backupsDir, 2);
    const logsInfo = calculateDirectorySize(logsDir, 2);

    const byTypeRows = database.prepare(`
      SELECT item_type, COUNT(*) AS cnt, COALESCE(SUM(file_size), 0) AS bytes
      FROM library_items
      WHERE item_type != 'folder'
      GROUP BY item_type
      ORDER BY bytes DESC
    `).all();

    let indexedLibraryBytes = 0;
    const byType = byTypeRows.map((r) => {
      const bytes = Number(r.bytes || 0);
      indexedLibraryBytes += bytes;
      return {
        type: r.item_type,
        count: Number(r.cnt || 0),
        bytes,
        formatted: formatBytes(bytes)
      };
    });

    const runtimeBytes = dbBytes + uploadsInfo.bytes + backupsInfo.bytes + logsInfo.bytes;
    const disk = getDiskSpaceInfo(dbPath ? path.dirname(dbPath) : process.cwd());

    return {
      indexedLibraryBytes,
      indexedLibraryFormatted: formatBytes(indexedLibraryBytes),
      runtimeBytes,
      runtimeFormatted: formatBytes(runtimeBytes),
      databaseBytes: dbBytes,
      databaseFormatted: formatBytes(dbBytes),
      uploadsBytes: uploadsInfo.bytes,
      uploadsFormatted: formatBytes(uploadsInfo.bytes),
      uploadsFiles: uploadsInfo.files,
      backupsBytes: backupsInfo.bytes,
      backupsFormatted: formatBytes(backupsInfo.bytes),
      backupsFiles: backupsInfo.files,
      logsBytes: logsInfo.bytes,
      logsFormatted: formatBytes(logsInfo.bytes),
      logsFiles: logsInfo.files,
      totalManagedBytes: indexedLibraryBytes + runtimeBytes,
      totalManagedFormatted: formatBytes(indexedLibraryBytes + runtimeBytes),
      byType,
      disk
    };
  }

  function getMoviesLibraryHealth() {
    const database = db();
    const runtime = typeof getRuntimeState === 'function' ? getRuntimeState() : {};
    const libPathsRows = database.prepare(`
      SELECT lp.*, s.name AS section_name
      FROM library_paths lp
      LEFT JOIN sections s ON s.id = lp.section_id
      ORDER BY lp.id ASC
    `).all();

    const sectionsRows = database.prepare(`
      SELECT s.id, s.name, s.scan_paths_json, s.auto_scan_enabled, s.last_sync_at, s.is_hidden,
             COUNT(li.id) AS items_count,
             SUM(CASE WHEN li.item_type = 'movie' THEN 1 ELSE 0 END) AS movies_count,
             SUM(CASE WHEN li.item_type = 'movie' AND li.disk_poster_path = '' AND li.custom_poster_path = '' AND li.selected_poster_path = '' THEN 1 ELSE 0 END) AS missing_posters
      FROM sections s
      LEFT JOIN library_items li ON li.section_id = s.id
      GROUP BY s.id
      ORDER BY s.sort_order ASC, s.id ASC
    `).all();

    const pathStatusList = [];
    const seenPaths = new Set();

    function checkAndPushPath(label, diskPath, sectionName, enabled) {
      const clean = String(diskPath || '').trim();
      if (!clean || seenPaths.has(clean.toLowerCase())) return;
      seenPaths.add(clean.toLowerCase());
      let exists = false;
      try { exists = fs.existsSync(clean); } catch (_e) { exists = false; }
      pathStatusList.push({
        label: label || path.basename(clean) || clean,
        diskPath: clean,
        sectionName: sectionName || '',
        isEnabled: Boolean(enabled),
        exists
      });
    }

    for (const lp of libPathsRows) {
      checkAndPushPath(lp.label, lp.disk_path, lp.section_name, lp.is_enabled);
    }

    const sectionsHealth = sectionsRows.map((s) => {
      let scanPaths = [];
      try {
        const parsed = JSON.parse(s.scan_paths_json || '[]');
        if (Array.isArray(parsed)) scanPaths = parsed;
      } catch (_e) { /* ignore */ }
      let onlinePaths = 0;
      for (const sp of scanPaths) {
        checkAndPushPath(s.name, sp, s.name, s.auto_scan_enabled);
        try { if (fs.existsSync(sp)) onlinePaths += 1; } catch (_e) { /* ignore */ }
      }
      return {
        id: Number(s.id),
        name: s.name,
        scanPathsCount: scanPaths.length,
        onlinePathsCount: onlinePaths,
        autoScanEnabled: Boolean(s.auto_scan_enabled),
        isHidden: Boolean(s.is_hidden),
        itemsCount: Number(s.items_count || 0),
        moviesCount: Number(s.movies_count || 0),
        missingPostersCount: Number(s.missing_posters || 0),
        lastSyncAt: s.last_sync_at || ''
      };
    });

    const scanErrorsCount = Number(database.prepare('SELECT COUNT(*) AS cnt FROM scan_errors').get()?.cnt || 0);
    const missingPostersTotal = sectionsHealth.reduce((sum, s) => sum + s.missingPostersCount, 0);
    const totalMovies = sectionsHealth.reduce((sum, s) => sum + s.moviesCount, 0);
    const onlinePathsCount = pathStatusList.filter((p) => p.exists).length;
    const offlinePathsCount = pathStatusList.filter((p) => !p.exists).length;

    let healthStatus = 'healthy';
    let healthLabel = 'ممتازة وجاهزة';
    if (scanErrorsCount > 0 || (pathStatusList.length > 0 && offlinePathsCount > 0)) {
      healthStatus = offlinePathsCount === pathStatusList.length && pathStatusList.length > 0 ? 'offline' : 'warning';
      healthLabel = healthStatus === 'offline' ? 'مسارات المكتبة غير متصلة' : 'تعمل مع بعض التنبيهات';
    } else if (pathStatusList.length === 0 && totalMovies === 0) {
      healthStatus = 'idle';
      healthLabel = 'بانتظار ربط مسارات الأفلام';
    }

    return {
      healthStatus,
      healthLabel,
      moviesRootPath: getSetting(database, 'movies_root_path', moviesRootPath || ''),
      defaultMoviesScanPath: getSetting(database, 'default_movies_scan_path', defaultMoviesScanPath || ''),
      autoScanIntervalMinutes: Number.parseInt(getSetting(database, 'auto_scan_interval_minutes', '15'), 10) || 15,
      totalPaths: pathStatusList.length,
      onlinePathsCount,
      offlinePathsCount,
      totalMovies,
      missingPostersTotal,
      scanErrorsCount,
      lastSyncSummary: runtime.lastSyncSummary || null,
      paths: pathStatusList.slice(0, 30),
      sections: sectionsHealth.slice(0, 30)
    };
  }

  function getErrorLogs({ source = 'all', limit = 80 } = {}) {
    const database = db();
    const safeLimit = Math.max(1, Math.min(300, Number.parseInt(limit, 10) || 80));
    const cleanSource = ['all', 'server', 'scan'].includes(String(source || 'all')) ? String(source || 'all') : 'all';

    const items = [];
    if (cleanSource === 'all' || cleanSource === 'server') {
      const logsDir = typeof getLogsDir === 'function' ? getLogsDir() : '';
      items.push(...readServerErrorLogs(logsDir, safeLimit));
    }

    if (cleanSource === 'all' || cleanSource === 'scan') {
      const scanRows = database.prepare(`
        SELECT id, section_id, section_name, target_path, error_code, message, created_at
        FROM scan_errors
        ORDER BY id DESC
        LIMIT ?
      `).all(safeLimit);

      for (const r of scanRows) {
        items.push({
          source: 'scan',
          level: 'WARN',
          code: r.error_code || 'SCAN_ERROR',
          message: r.message || 'خطأ أثناء فحص مسار المكتبة',
          details: r.section_name ? `القسم: ${r.section_name}` : '',
          target: r.target_path || '',
          createdAt: r.created_at || '',
          createdAtMs: parseSqlDateMs(r.created_at)
        });
      }
    }

    items.sort((a, b) => b.createdAtMs - a.createdAtMs);
    const logStats = typeof getLogStats === 'function' ? getLogStats() : {};
    return {
      source: cleanSource,
      totalServerErrors: Number(logStats.totalErrors || 0),
      blockedSecurityRequests: Number(logStats.blockedRequests || 0),
      totalScanErrors: Number(database.prepare('SELECT COUNT(*) AS cnt FROM scan_errors').get()?.cnt || 0),
      entries: items.slice(0, safeLimit)
    };
  }

  function getAdminOperationsLog({ source = 'all', limit = 100 } = {}) {
    const database = db();
    const safeLimit = Math.max(1, Math.min(300, Number.parseInt(limit, 10) || 100));
    const cleanSource = ['all', 'admin', 'auth', 'moderation'].includes(String(source || 'all')) ? String(source || 'all') : 'all';

    const entries = [];
    if (cleanSource === 'all' || cleanSource === 'admin') {
      const rows = database.prepare('SELECT id, actor, action, details, level, created_at FROM activity_logs ORDER BY id DESC LIMIT ?').all(safeLimit);
      for (const r of rows) {
        entries.push({
          id: `act_${r.id}`,
          source: 'admin',
          actor: r.actor || 'system',
          action: r.action || '',
          details: r.details || '',
          level: r.level || 'info',
          createdAt: r.created_at || '',
          createdAtMs: parseSqlDateMs(r.created_at)
        });
      }
    }

    if (cleanSource === 'all' || cleanSource === 'auth') {
      const rows = database.prepare('SELECT id, username, display_name, event_type, ip_address, details, created_at FROM auth_logs ORDER BY id DESC LIMIT ?').all(safeLimit);
      for (const r of rows) {
        entries.push({
          id: `auth_${r.id}`,
          source: 'auth',
          actor: r.display_name || r.username || 'مستخدم',
          action: r.event_type || 'auth',
          details: `${r.details || ''}${r.ip_address ? ` (${r.ip_address})` : ''}`.trim(),
          level: ['login_failed', 'login_blocked_disabled', 'login_blocked_admin'].includes(r.event_type) ? 'warn' : 'info',
          createdAt: r.created_at || '',
          createdAtMs: parseSqlDateMs(r.created_at)
        });
      }
    }

    if (cleanSource === 'all' || cleanSource === 'moderation') {
      const rows = database.prepare('SELECT id, actor_name, action, target_name, reason, created_at FROM chat_moderation_logs ORDER BY id DESC LIMIT ?').all(safeLimit);
      for (const r of rows) {
        entries.push({
          id: `mod_${r.id}`,
          source: 'moderation',
          actor: r.actor_name || 'مشرف',
          action: `إشراف الدردشة: ${r.action}`,
          details: `${r.target_name || ''}${r.reason ? ` — ${r.reason}` : ''}`.trim(),
          level: 'warn',
          createdAt: r.created_at || '',
          createdAtMs: parseSqlDateMs(r.created_at)
        });
      }
    }

    entries.sort((a, b) => b.createdAtMs - a.createdAtMs);
    return {
      source: cleanSource,
      totalCount: entries.length,
      entries: entries.slice(0, safeLimit)
    };
  }

  function getPeriodReport(periodRaw = 'week') {
    const database = db();
    const period = normalizePeriod(periodRaw);
    const nowMs = Date.now();
    const { buckets, sinceSql, sinceMs } = buildTimeBuckets(period, nowMs);
    const bucketMap = new Map(buckets.map((b) => [b.key, b]));

    function keyFromSql(sqlDateStr) {
      const ms = parseSqlDateMs(sqlDateStr);
      if (!ms) return '';
      const iso = new Date(ms).toISOString();
      return period === 'day' ? iso.slice(0, 13) : iso.slice(0, 10);
    }

    function keyFromMs(msVal) {
      const num = Number(msVal || 0);
      if (!num) return '';
      const iso = new Date(num).toISOString();
      return period === 'day' ? iso.slice(0, 13) : iso.slice(0, 10);
    }

    const totals = {
      views: 0,
      downloads: 0,
      adminOps: 0,
      logins: 0,
      newItems: 0,
      chatMessages: 0,
      notificationsSent: 0
    };

    const watchRows = database.prepare(`
      SELECT action_type, created_at
      FROM watch_history
      WHERE created_at >= ?
    `).all(sinceSql);
    for (const r of watchRows) {
      const b = bucketMap.get(keyFromSql(r.created_at));
      if (r.action_type === 'download') {
        totals.downloads += 1;
        if (b) b.downloads += 1;
      } else {
        totals.views += 1;
        if (b) b.views += 1;
      }
    }

    const actRows = database.prepare('SELECT created_at FROM activity_logs WHERE created_at >= ?').all(sinceSql);
    for (const r of actRows) {
      totals.adminOps += 1;
      const b = bucketMap.get(keyFromSql(r.created_at));
      if (b) b.adminOps += 1;
    }

    const authRows = database.prepare("SELECT created_at FROM auth_logs WHERE created_at >= ? AND event_type IN ('login_success', 'admin_setup', 'login', 'setup')").all(sinceSql);
    for (const r of authRows) {
      totals.logins += 1;
      const b = bucketMap.get(keyFromSql(r.created_at));
      if (b) b.logins += 1;
    }

    const itemRows = database.prepare('SELECT first_seen_at FROM library_items WHERE first_seen_at >= ?').all(sinceSql);
    for (const r of itemRows) {
      totals.newItems += 1;
      const b = bucketMap.get(keyFromSql(r.first_seen_at));
      if (b) b.newItems += 1;
    }

    const chatRows = database.prepare('SELECT created_at_ms FROM chat_messages WHERE created_at_ms >= ?').all(sinceMs);
    for (const r of chatRows) {
      totals.chatMessages += 1;
      const b = bucketMap.get(keyFromMs(r.created_at_ms));
      if (b) b.chatMessages += 1;
    }

    const notifCountRow = database.prepare('SELECT COUNT(*) AS cnt FROM notifications WHERE created_at_ms >= ?').get(sinceMs);
    totals.notificationsSent = Number(notifCountRow?.cnt || 0);

    const topInPeriodRows = database.prepare(`
      SELECT item_id, item_title, COUNT(*) AS hits
      FROM watch_history
      WHERE created_at >= ? AND action_type != 'download' AND item_title != ''
      GROUP BY item_id, item_title
      ORDER BY hits DESC
      LIMIT 8
    `).all(sinceSql);

    const topSectionsRows = database.prepare(`
      SELECT s.id, s.name, COUNT(li.id) AS items_count, COALESCE(SUM(li.views), 0) + s.views AS total_views
      FROM sections s
      LEFT JOIN library_items li ON li.section_id = s.id
      GROUP BY s.id
      ORDER BY total_views DESC, items_count DESC
      LIMIT 8
    `).all();

    return {
      period,
      periodLabel: PERIOD_LABELS[period],
      sinceIso: new Date(sinceMs).toISOString(),
      generatedAt: new Date(nowMs).toISOString(),
      totals,
      series: buckets,
      topWatchedInPeriod: topInPeriodRows.map((r) => ({
        itemId: r.item_id ? Number(r.item_id) : null,
        title: r.item_title,
        views: Number(r.hits || 0)
      })),
      topSections: topSectionsRows.map((s) => ({
        id: Number(s.id),
        name: s.name,
        itemsCount: Number(s.items_count || 0),
        views: Number(s.total_views || 0)
      }))
    };
  }

  function getServerStatusSummary() {
    const runtime = typeof getRuntimeState === 'function' ? getRuntimeState() : {};
    const logStats = typeof getLogStats === 'function' ? getLogStats() : {};
    const mem = process.memoryUsage();
    const totalMem = os.totalmem();
    const freeMem = os.freemem();
    const usedMem = Math.max(0, totalMem - freeMem);
    const loadAvg = os.loadavg ? os.loadavg() : [0, 0, 0];

    return {
      status: 'online',
      statusLabel: 'يعمل بكفاءة',
      primaryLanUrl: runtime.primaryLanUrl || '',
      configuredHost: runtime.configuredHost || '10.10.10.10',
      bindHost: runtime.bindHost || '0.0.0.0',
      port: Number(runtime.port || 3000),
      uptimeSeconds: Math.floor((Date.now() - Number(runtime.startedAtMs || Date.now())) / 1000),
      activeStreams: Number(runtime.activeStreams || 0),
      hostname: os.hostname(),
      platform: `${os.platform()} ${os.arch()}`,
      nodeVersion: process.version,
      cpuCount: os.cpus ? os.cpus().length : 1,
      loadAvg1m: Number((loadAvg[0] || 0).toFixed(2)),
      memoryRssMB: Math.round(mem.rss / (1024 * 1024)),
      memoryHeapUsedMB: Math.round(mem.heapUsed / (1024 * 1024)),
      systemTotalMemGB: Number((totalMem / (1024 * 1024 * 1024)).toFixed(1)),
      systemFreeMemGB: Number((freeMem / (1024 * 1024 * 1024)).toFixed(1)),
      systemMemUsedPercent: totalMem > 0 ? Number(((usedMem / totalMem) * 100).toFixed(1)) : 0,
      totalRequests: Number(logStats.totalRequests || 0),
      totalErrors: Number(logStats.totalErrors || 0),
      blockedRequests: Number(logStats.blockedRequests || 0)
    };
  }

  function getGeneralSettingsSnapshot() {
    const database = db();
    return {
      site_name: getSetting(database, 'site_name', 'استراحة الكامل'),
      site_subtitle: getSetting(database, 'site_subtitle', 'المكتبة المحلية'),
      movies_root_path: getSetting(database, 'movies_root_path', moviesRootPath || ''),
      default_movies_scan_path: getSetting(database, 'default_movies_scan_path', defaultMoviesScanPath || ''),
      auto_scan_interval_minutes: getSetting(database, 'auto_scan_interval_minutes', '15'),
      global_download_speed_kbps: getSetting(database, 'global_download_speed_kbps', '0'),
      notifications_enabled: getSetting(database, 'notifications_enabled', '1'),
      popups_enabled: getSetting(database, 'popups_enabled', '1'),
      chat_enabled: getSetting(database, 'chat_enabled', '1')
    };
  }

  function getExecutiveOverview(periodRaw = 'week') {
    const period = normalizePeriod(periodRaw);
    const users = getUsersSummary();
    const devices = getConnectedDevicesSummary();
    const library = getMoviesAndFilesSummary();
    const viewsData = getViewsAndTopMovies(10);
    const server = getServerStatusSummary();
    const storage = getStorageSummary();
    const moviesLibrary = getMoviesLibraryHealth();
    const errors = getErrorLogs({ source: 'all', limit: 30 });
    const operations = getAdminOperationsLog({ source: 'all', limit: 30 });
    const report = getPeriodReport(period);
    const backups = typeof listBackups === 'function' ? listBackups().slice(0, 10) : [];
    const generalSettings = getGeneralSettingsSnapshot();

    const totalViews = library.sectionViews + library.itemViews;

    return {
      generatedAt: new Date().toISOString(),
      period,
      kpis: {
        usersCount: users.totalUsers,
        activeUsersCount: users.activeUsers,
        onlineUsersCount: users.onlineUsersCount,
        connectedDevicesCount: devices.connectedDevicesCount,
        moviesCount: library.totalMovies,
        filesCount: library.totalFiles,
        totalItemsCount: library.totalItems,
        sectionsCount: library.totalSections,
        totalViews,
        periodViews: report.totals.views,
        periodDownloads: report.totals.downloads,
        activeStreams: server.activeStreams,
        storageUsedFormatted: storage.totalManagedFormatted,
        storageUsedBytes: storage.totalManagedBytes,
        errorsCount: errors.totalServerErrors + errors.totalScanErrors,
        backupsCount: backups.length
      },
      users,
      devices,
      library,
      topMovies: viewsData.topMovies,
      watchEventsTotal: viewsData.watchEventsTotal,
      downloadEventsTotal: viewsData.downloadEventsTotal,
      server,
      storage,
      moviesLibrary,
      errors,
      operations,
      report,
      backups,
      generalSettings
    };
  }

  function buildExportPayload(periodRaw = 'week', formatRaw = 'json') {
    const period = normalizePeriod(periodRaw);
    const format = normalizeFormat(formatRaw);
    const overview = getExecutiveOverview(period);
    const stamp = new Date().toISOString().slice(0, 10);

    if (format === 'json') {
      return {
        format: 'json',
        contentType: 'application/json; charset=utf-8',
        filename: `alkamel-report-${period}-${stamp}.json`,
        body: JSON.stringify(overview, null, 2)
      };
    }

    if (format === 'csv') {
      const lines = [];
      const pushRow = (arr) => lines.push(arr.map(sanitizeCsvCell).join(','));

      pushRow(['تقرير استراحة الكامل التنفيذي', overview.report.periodLabel, overview.generatedAt]);
      pushRow([]);
      pushRow(['المؤشر', 'القيمة']);
      pushRow(['عدد المستخدمين', overview.kpis.usersCount]);
      pushRow(['عدد الأجهزة المتصلة', overview.kpis.connectedDevicesCount]);
      pushRow(['عدد الأفلام', overview.kpis.moviesCount]);
      pushRow(['عدد الملفات والمواد', overview.kpis.filesCount]);
      pushRow(['إجمالي المشاهدات', overview.kpis.totalViews]);
      pushRow(['مشاهدات الفترة', overview.report.totals.views]);
      pushRow(['تنزيلات الفترة', overview.report.totals.downloads]);
      pushRow(['العمليات الإدارية بالفترة', overview.report.totals.adminOps]);
      pushRow(['مساحة التخزين المدارة', overview.storage.totalManagedFormatted]);
      pushRow(['حالة السيرفر', overview.server.statusLabel]);
      pushRow(['حالة مكتبة الأفلام', overview.moviesLibrary.healthLabel]);
      pushRow(['عدد الأخطاء المسجلة', overview.kpis.errorsCount]);

      pushRow([]);
      pushRow(['التوزيع الزمني للفترة', 'المشاهدات', 'التنزيلات', 'العمليات الإدارية', 'تسجيلات الدخول', 'محتوى جديد', 'رسائل الدردشة']);
      for (const b of overview.report.series) {
        pushRow([b.label, b.views, b.downloads, b.adminOps, b.logins, b.newItems, b.chatMessages]);
      }

      pushRow([]);
      pushRow(['أكثر الأفلام مشاهدة', 'القسم', 'المشاهدات', 'الحجم']);
      for (const m of overview.topMovies) {
        pushRow([m.title, m.sectionName, m.views, m.sizeFormatted]);
      }

      pushRow([]);
      pushRow(['سجل العمليات الإدارية', 'المنفّذ', 'العملية', 'التفاصيل', 'التاريخ']);
      for (const op of overview.operations.entries.slice(0, 30)) {
        pushRow([op.source, op.actor, op.action, op.details, op.createdAt]);
      }

      // UTF-8 BOM for proper Arabic display in Microsoft Excel
      return {
        format: 'csv',
        contentType: 'text/csv; charset=utf-8',
        filename: `alkamel-report-${period}-${stamp}.csv`,
        body: `\uFEFF${lines.join('\r\n')}\r\n`
      };
    }

    // Printable offline Arabic RTL HTML report
    const topMoviesRows = overview.topMovies.map((m, idx) => `
      <tr>
        <td>${idx + 1}</td>
        <td>${escapeHtml(m.title)}</td>
        <td>${escapeHtml(m.sectionName)}</td>
        <td>${Number(m.views)}</td>
        <td>${escapeHtml(m.sizeFormatted)}</td>
      </tr>
    `).join('') || '<tr><td colspan="5">لا توجد بيانات مشاهدة بعد</td></tr>';

    const seriesRows = overview.report.series.map((b) => `
      <tr>
        <td>${escapeHtml(b.label)}</td>
        <td>${Number(b.views)}</td>
        <td>${Number(b.downloads)}</td>
        <td>${Number(b.adminOps)}</td>
        <td>${Number(b.logins)}</td>
        <td>${Number(b.newItems)}</td>
      </tr>
    `).join('');

    const html = `<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
  <meta charset="UTF-8" />
  <title>تقرير استراحة الكامل — ${escapeHtml(overview.report.periodLabel)}</title>
  <style>
    body { font-family: Tahoma, Arial, sans-serif; background: #f8fafc; color: #0f172a; margin: 24px; line-height: 1.6; }
    h1, h2 { margin: 0 0 10px; color: #0c4a6e; }
    .meta { color: #475569; font-size: 13px; margin-bottom: 18px; }
    .grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 10px; margin-bottom: 20px; }
    .card { background: #fff; border: 1px solid #cbd5e1; border-radius: 8px; padding: 12px; }
    .card .lbl { font-size: 12px; color: #64748b; }
    .card .val { font-size: 20px; font-weight: 700; margin-top: 4px; color: #0f172a; }
    table { width: 100%; border-collapse: collapse; background: #fff; margin-bottom: 20px; font-size: 13px; }
    th, td { border: 1px solid #cbd5e1; padding: 8px 10px; text-align: right; }
    th { background: #e2e8f0; color: #0f172a; }
    @media print { body { margin: 0; background: #fff; } }
  </style>
</head>
<body>
  <h1>تقرير لوحة التحكم — ${escapeHtml(overview.generalSettings.site_name)}</h1>
  <div class="meta">الفترة: ${escapeHtml(overview.report.periodLabel)} • تاريخ التوليد: ${escapeHtml(overview.generatedAt)} • حالة السيرفر: ${escapeHtml(overview.server.statusLabel)}</div>
  <div class="grid">
    <div class="card"><div class="lbl">عدد المستخدمين</div><div class="val">${Number(overview.kpis.usersCount)}</div></div>
    <div class="card"><div class="lbl">الأجهزة المتصلة</div><div class="val">${Number(overview.kpis.connectedDevicesCount)}</div></div>
    <div class="card"><div class="lbl">الأفلام / الملفات</div><div class="val">${Number(overview.kpis.moviesCount)} / ${Number(overview.kpis.filesCount)}</div></div>
    <div class="card"><div class="lbl">إجمالي المشاهدات</div><div class="val">${Number(overview.kpis.totalViews)}</div></div>
    <div class="card"><div class="lbl">مساحة التخزين المدارة</div><div class="val">${escapeHtml(overview.storage.totalManagedFormatted)}</div></div>
    <div class="card"><div class="lbl">حالة مكتبة الأفلام</div><div class="val">${escapeHtml(overview.moviesLibrary.healthLabel)}</div></div>
    <div class="card"><div class="lbl">الأخطاء المسجلة</div><div class="val">${Number(overview.kpis.errorsCount)}</div></div>
    <div class="card"><div class="lbl">النسخ الاحتياطية</div><div class="val">${Number(overview.kpis.backupsCount)}</div></div>
  </div>
  <h2>أكثر الأفلام مشاهدة</h2>
  <table>
    <thead><tr><th>#</th><th>العنوان</th><th>القسم</th><th>المشاهدات</th><th>الحجم</th></tr></thead>
    <tbody>${topMoviesRows}</tbody>
  </table>
  <h2>التقرير الزمني (${escapeHtml(overview.report.periodLabel)})</h2>
  <table>
    <thead><tr><th>الفترة</th><th>المشاهدات</th><th>التنزيلات</th><th>العمليات الإدارية</th><th>تسجيلات الدخول</th><th>محتوى جديد</th></tr></thead>
    <tbody>${seriesRows}</tbody>
  </table>
</body>
</html>`;

    return {
      format: 'html',
      contentType: 'text/html; charset=utf-8',
      filename: `alkamel-report-${period}-${stamp}.html`,
      body: html
    };
  }

  return {
    normalizePeriod,
    normalizeFormat,
    getUsersSummary,
    getConnectedDevicesSummary,
    getMoviesAndFilesSummary,
    getViewsAndTopMovies,
    getStorageSummary,
    getMoviesLibraryHealth,
    getErrorLogs,
    getAdminOperationsLog,
    getPeriodReport,
    getServerStatusSummary,
    getExecutiveOverview,
    buildExportPayload
  };
}

function classifyUserAgent(uaRaw) {
  const ua = String(uaRaw || '').toLowerCase();
  if (!ua) return 'جهاز شبكة محلية';
  if (ua.includes('android')) return 'هاتف/لوحي Android';
  if (ua.includes('iphone') || ua.includes('ipad')) return 'جهاز iPhone/iPad';
  if (ua.includes('smart-tv') || ua.includes('tizen') || ua.includes('webos')) return 'تلفاز ذكي';
  if (ua.includes('windows')) return 'كمبيوتر Windows';
  if (ua.includes('mac os') || ua.includes('macintosh')) return 'كمبيوتر macOS';
  if (ua.includes('linux')) return 'جهاز Linux';
  return 'متصفح شبكة محلية';
}

module.exports = {
  normalizePeriod,
  normalizeFormat,
  sanitizeCsvCell,
  escapeHtml,
  classifyUserAgent,
  createReportsService
};
