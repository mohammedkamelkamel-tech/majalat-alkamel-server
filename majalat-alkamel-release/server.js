'use strict';

const express = require('express');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { Readable, Transform } = require('stream');

const {
  SUGGESTED_PORTS,
  loadConfig,
  saveServerConfig,
  sanitizeHost,
  sanitizeBindAddress,
  sanitizePort,
  validateUserPort
} = require('./config');

const {
  toCompactSearchText,
  parseAltTitles,
  buildSmartQueryProfile,
  buildSmartDocProfile,
  scoreSmartDocument
} = require('./lib/smart-search');

const {
  DOWNLOAD_SCHEDULE_SETTING_KEYS,
  ARABIC_WEEKDAYS,
  normalizeScheduleTime,
  serializeScheduleDays,
  sanitizeTimezone,
  resolveSectionDownloadAllowance,
  resolveEffectiveDownloadPolicy
} = require('./lib/download-policy');

const {
  cleanMediaTitleForPosterSearch,
  resolvePosterContentKind,
  isGenericCategoryFolderTitle,
  formatRejectReasonAr,
  detectValidPosterImage,
  fetchPosterImageOnline,
  isValidImageFileOnDisk,
  findLocalDiskPosterNearItem,
  resolveFolderPosterTargetPath,
  writeBufferAtomically,
  ANIME_SECTION_OR_TITLE_RE,
  PROGRAM_SECTION_OR_TITLE_RE,
  SERIES_SECTION_OR_TITLE_RE
} = require('./lib/poster-fetcher');

const {
  ROLE_PERMISSIONS,
  ALL_PERMISSION_KEYS,
  isRootAdminRole,
  getRolePermissions,
  hasPermission,
  canAccessAdminPanel,
  parseAllowedSectionIds,
  sanitizeUserPreferences,
  parseUserPreferences,
  parseSectionAcl,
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
  normalizeArabicSearchText,
  extractReleaseYear,
  extractItemCategory,
  tokenizeNormalizedText,
  indexLibraryItemSearch,
  rebuildAllSearchIndexes,
  toggleFavoriteItem,
  getFavoriteItemIds,
  isItemFavorited,
  removeFavoriteItem,
  clearAllScanErrors,
  savePlaybackProgress,
  getPlaybackProgress,
  getDevicePlaybackProgressMap,
  deletePlaybackProgress,
  ensureDefaultSettings,
  createAdminSession,
  validateAdminSession,
  resolveSafeBackupPath,
  resolveSafeBackupPathInDirs,
  normalizeBackupRootEntries,
  listBackupSnapshots,
  createBackupSnapshot,
  createZipBackupSnapshot,
  deleteBackupSnapshot,
  restoreBackupBuffer,
  restoreBackupBufferAsync,
  restoreBackupSnapshot,
  restoreBackupSnapshotAsync
} = require('./database');

const {
  formatServerUrl,
  getLanAddresses: collectLanAddresses,
  resolveBindHost,
  buildServerAccessUrls,
  checkPortAvailability
} = require('./server/network');

const {
  createLogger,
  extractClientIp
} = require('./server/logger');

const {
  createSecurityMiddleware,
  createCompressionMiddleware,
  hasValidImageMagicBytes,
  resolveRealPathSafe,
  resolveSafeChildFile
} = require('./server/security');

const {
  getMimeType,
  classifyFileExtension,
  normalizeDiskPath,
  normalizePathNorm,
  canonicalPathKey,
  isPathInsideRoot,
  isBlockedSystemPath,
  isWithinAllowedEnvRoots,
  shouldIgnoreEntry,
  cleanDisplayTitle,
  formatFileSize,
  naturalCompare,
  parseIsoMs,
  parseScanPaths,
  parseMovieAssetsJson,
  convertSubtitleBufferToVtt,
  findFolderPosterFile,
  listAvailableDrives,
  resolveExistingDiskPathFuzzy,
  resolveSubSectionDiskFolder,
  resolveDiskFolderForItem,
  syncFolderOnDemand,
  syncSection,
  syncAllAutoSections,
  syncAllAutoSectionsAsync
} = require('./lib/scanner');

const {
  DEFAULT_ALLOWED_DOWNLOAD_EXTENSIONS,
  parseAllowedExtensions,
  serializeAllowedExtensions,
  isSensitiveServerFile,
  evaluateDownloadPermission,
  getFilePreviewInfo,
  inspectVideoCompatibility,
  buildStrongFileEtag,
  getCachedImageMeta,
  matchesIfNoneMatch,
  matchesIfModifiedSince,
  evaluateIfRange,
  parseSingleByteRange,
  readTextPreviewStreamSafe,
  getImageCacheStats,
  clearImageMetaCache
} = require('./lib/media-files');

const {
  createChatEngine,
  canModerateChat
} = require('./lib/chat-ws');

const {
  createNotificationsService,
  sanitizeAppPromoUrl
} = require('./lib/notifications');

const {
  createReportsService,
  classifyUserAgent
} = require('./lib/reports');

const {
  DEFAULT_THEME_ID,
  THEME_ID_RE,
  MAX_THEME_ARCHIVE_BYTES,
  resolveThemeAssetPath,
  getActiveThemeId,
  listInstalledThemes,
  installThemeFromBuffer,
  activateTheme,
  deleteTheme,
  resolvePortalIndexResponse
} = require('./lib/themes');

// ============================================================================
// 1. Centralized Configuration & pkg-safe Runtime Paths
// ============================================================================
function parseCliStartupArgs(argv) {
  const result = { port: undefined, headless: false, bindHost: undefined };
  const list = Array.isArray(argv) ? argv : [];
  for (let i = 0; i < list.length; i++) {
    const arg = String(list[i] || '').trim();
    if (arg === '--headless' || arg === '--background' || arg === '--cli') {
      result.headless = true;
    } else if (arg === '--port' || arg === '-p') {
      const nextVal = list[++i];
      const check = validateUserPort(nextVal, { allowPort80: true });
      if (!check.valid) throw new Error(check.error);
      result.port = check.port;
    } else if (arg.startsWith('--port=')) {
      const check = validateUserPort(arg.slice('--port='.length), { allowPort80: true });
      if (!check.valid) throw new Error(check.error);
      result.port = check.port;
    } else if (arg === '--bind' || arg === '--host') {
      const nextHost = String(list[++i] || '').trim();
      if (nextHost) result.bindHost = sanitizeBindAddress(nextHost, '0.0.0.0');
    } else if (arg.startsWith('--bind=')) {
      const nextHost = arg.slice('--bind='.length).trim();
      if (nextHost) result.bindHost = sanitizeBindAddress(nextHost, '0.0.0.0');
    } else if (arg.startsWith('--host=')) {
      const nextHost = arg.slice('--host='.length).trim();
      if (nextHost) result.bindHost = sanitizeBindAddress(nextHost, '0.0.0.0');
    }
  }
  return result;
}

let CLI_STARTUP_ARGS = { port: undefined, headless: false, bindHost: undefined };
if (require.main === module) {
  try {
    CLI_STARTUP_ARGS = parseCliStartupArgs(process.argv.slice(2));
    if (CLI_STARTUP_ARGS.port !== undefined) {
      process.env.PORT = String(CLI_STARTUP_ARGS.port);
    }
    if (CLI_STARTUP_ARGS.headless) {
      process.env.ALKAMEL_HEADLESS = '1';
    }
    if (CLI_STARTUP_ARGS.bindHost) {
      process.env.BIND_HOST = CLI_STARTUP_ARGS.bindHost;
    } else if (process.env.ALKAMEL_HEADLESS === '1' && !process.env.BIND_HOST && !process.env.HOST) {
      process.env.BIND_HOST = '0.0.0.0';
    }
  } catch (err) {
    console.error(`[ERROR] ${err && err.message ? err.message : err}`);
    process.exit(1);
  }
}

const APP_CONFIG = loadConfig();
const IS_PKG = APP_CONFIG.isPkg;
const APP_DIR = APP_CONFIG.appDir;
const RUNTIME_DIR = APP_CONFIG.runtimeDir;

const PUBLIC_DIR = APP_CONFIG.publicDir;
const SQL_WASM_PATH = APP_CONFIG.sqlWasmPath;

const DB_PATH = APP_CONFIG.storage.dbPath;
const BACKUPS_DIR = APP_CONFIG.storage.backupsDir;
const UPLOADS_DIR = APP_CONFIG.storage.uploadsDir;
const POSTERS_DIR = APP_CONFIG.storage.postersDir;
const FILES_UPLOAD_DIR = path.join(UPLOADS_DIR, 'files');
const AVATARS_DIR = path.join(UPLOADS_DIR, 'avatars');
const ANNOUNCEMENTS_DIR = path.join(UPLOADS_DIR, 'announcements');
const BANNERS_DIR = path.join(UPLOADS_DIR, 'banners');
const BUILTIN_THEMES_DIR = path.join(PUBLIC_DIR, 'themes');
const THEMES_DIR = IS_PKG ? path.join(RUNTIME_DIR, 'public', 'themes') : BUILTIN_THEMES_DIR;
const LOGS_DIR = APP_CONFIG.storage.logsDir;
const PID_FILE = APP_CONFIG.storage.pidFile;
const DEFAULT_LIBRARY_DIR = APP_CONFIG.storage.defaultLibraryDir;
const MOVIES_ROOT_PATH = normalizeDiskPath(APP_CONFIG.storage.moviesRootPath);
const DEFAULT_MOVIES_SCAN_PATH = normalizeDiskPath(APP_CONFIG.storage.defaultMoviesScanPath);

const CONFIGURED_HOST = APP_CONFIG.server.host;
const BIND_RESOLUTION = resolveBindHost(APP_CONFIG.server.bindAddress, APP_CONFIG.server.autoFallbackBind);
const HOST = BIND_RESOLUTION.bindHost;
const PORT = APP_CONFIG.server.port;

for (const dir of [UPLOADS_DIR, POSTERS_DIR, FILES_UPLOAD_DIR, AVATARS_DIR, ANNOUNCEMENTS_DIR, BANNERS_DIR, THEMES_DIR, LOGS_DIR, BACKUPS_DIR, DEFAULT_LIBRARY_DIR, path.dirname(PID_FILE)]) {
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (dirErr) {
    console.error(`[STARTUP DIR WARN] Could not create directory "${dir}": ${dirErr.message}`);
  }
}

const logger = createLogger(LOGS_DIR);

let db = null;
let activeDbPath = DB_PATH;
let activeBackupsDir = BACKUPS_DIR;
let activeUploadsDir = UPLOADS_DIR;
let activePostersDir = POSTERS_DIR;
let activeAnnouncementsDir = ANNOUNCEMENTS_DIR;
let activeBannersDir = BANNERS_DIR;
let activeThemesDir = THEMES_DIR;

const chatEngine = createChatEngine({
  getDb: () => db,
  getAuthUserFromRequest: (req) => getOptionalAuthUser(req),
  getClientIp: (req) => extractClientIp(req),
  logger
});

const notificationsService = createNotificationsService({
  getDb: () => db,
  announcementsDir: ANNOUNCEMENTS_DIR,
  getAnnouncementsDir: () => activeAnnouncementsDir,
  bannersDir: BANNERS_DIR,
  getBannersDir: () => activeBannersDir,
  broadcastEvent: (type, payload, opts) => chatEngine.broadcastSystemEvent(type, payload, opts),
  logger
});
const serverRuntime = {
  startedAtMs: Date.now(),
  activeStreams: 0,
  activePortalRequests: 0,
  lastPortalActivityAt: 0,
  activeConnections: 0,
  peakConnections: 0,
  recentClients: new Map(),
  recentDevices: new Map(),
  backgroundRelinkSections: new Set(),
  browseRelinkCooldown: new Map(),
  scanTimer: null,
  scanBackoffTimer: null,
  startupSyncTimer: null,
  startupSyncRunning: false,
  startupSyncStatus: 'idle',
  startupDurationMs: 0,
  isClosing: false,
  periodicScanRunning: false,
  lastSyncSummary: null,
  configuredHost: CONFIGURED_HOST,
  bindHost: HOST,
  port: PORT,
  configPath: APP_CONFIG.configPath,
  logsDir: LOGS_DIR,
  pidFile: PID_FILE,
  skipConfigFileSave: false,
  extraBackupDirs: [],
  restoreInProgress: false,
  activeRestoreJobId: '',
  activeRestoreToken: '',
  perf: {
    samples: new Float64Array(128),
    index: 0,
    count: 0,
    totalRequests: 0,
    slowRequests: 0,
    lastResponseTimeMs: 0
  },
  postRestoreSyncState: {
    active: false,
    status: 'idle',
    jobId: '',
    startedAt: '',
    finishedAt: '',
    totalSections: 0,
    processedSections: 0,
    sectionsSynced: 0,
    currentSection: '',
    addedCount: 0,
    updatedCount: 0,
    unchangedCount: 0,
    removedCount: 0,
    relinkedPathsCount: 0,
    message: '',
    error: ''
  }
};

function recordApiResponseTime(durationMs) {
  const ms = Number.isFinite(durationMs) && durationMs >= 0 ? durationMs : 0;
  const p = serverRuntime.perf;
  p.samples[p.index] = ms;
  p.index = (p.index + 1) % p.samples.length;
  if (p.count < p.samples.length) p.count += 1;
  p.totalRequests += 1;
  p.lastResponseTimeMs = Number(ms.toFixed(1));
  if (ms >= 400) p.slowRequests += 1;
}

function getActiveBackgroundTasksSummary() {
  const diskScan = (serverRuntime.syncInProgress || serverRuntime.periodicScanRunning || serverRuntime.startupSyncRunning) ? 1 : 0;
  const postRestoreSync = serverRuntime.postRestoreSyncState && serverRuntime.postRestoreSyncState.active ? 1 : 0;
  const posterFetch = (typeof activePosterFetchJobId === 'string' && activePosterFetchJobId) ? 1 : 0;
  const restore = serverRuntime.restoreInProgress ? 1 : 0;
  const sectionRelink = serverRuntime.backgroundRelinkSections ? serverRuntime.backgroundRelinkSections.size : 0;
  const total = diskScan + postRestoreSync + posterFetch + restore + sectionRelink;
  return {
    total,
    diskScan,
    postRestoreSync,
    posterFetch,
    restore,
    sectionRelink,
    activeStreams: serverRuntime.activeStreams,
    activePortalRequests: serverRuntime.activePortalRequests,
    concurrencyCaps: {
      diskScan: 1,
      posterFetch: 1,
      sectionSync: 1
    }
  };
}

function getPerformanceMetricsSummary() {
  const p = serverRuntime.perf;
  const n = p.count;
  let avgMs = 0;
  let p95Ms = 0;
  if (n > 0) {
    let sum = 0;
    const arr = new Array(n);
    for (let i = 0; i < n; i += 1) {
      const v = p.samples[i];
      sum += v;
      arr[i] = v;
    }
    avgMs = Number((sum / n).toFixed(1));
    arr.sort((a, b) => a - b);
    p95Ms = Number(arr[Math.min(n - 1, Math.floor(n * 0.95))].toFixed(1));
  }
  const mem = process.memoryUsage();
  const activeTasks = getActiveBackgroundTasksSummary();
  return {
    avgResponseTimeMs: avgMs,
    p95ResponseTimeMs: p95Ms,
    lastResponseTimeMs: p.lastResponseTimeMs,
    requestsSampled: p.totalRequests,
    slowRequests: p.slowRequests,
    activeTasks,
    memoryRssMb: Number((mem.rss / (1024 * 1024)).toFixed(1)),
    memoryHeapUsedMb: Number((mem.heapUsed / (1024 * 1024)).toFixed(1)),
    cacheEntries: {
      queryCache: typeof queryCacheStore !== 'undefined' ? queryCacheStore.size : 0,
      fsExistsCache: typeof fsExistsCache !== 'undefined' ? fsExistsCache.size : 0,
      posterFingerprintCache: typeof posterFingerprintCache !== 'undefined' ? posterFingerprintCache.size : 0
    }
  };
}

function logPerformanceSnapshot(reason = 'status') {
  try {
    const perf = getPerformanceMetricsSummary();
    logger.info('ملخص أداء السيرفر', {
      reason,
      avgResponseTimeMs: perf.avgResponseTimeMs,
      p95ResponseTimeMs: perf.p95ResponseTimeMs,
      activeTasks: perf.activeTasks.total,
      activeStreams: perf.activeTasks.activeStreams,
      memoryRssMb: perf.memoryRssMb,
      memoryHeapUsedMb: perf.memoryHeapUsedMb
    });
  } catch (_e) { /* ignore */ }
}

function getBackupDiscoveryDirs() {
  const extras = [];
  const pushExtra = (entry) => {
    if (!entry) return;
    if (typeof entry === 'string') {
      const cleaned = entry.trim();
      if (cleaned) extras.push({ dir: cleaned, includeSubdirs: true });
      return;
    }
    if (entry.dir && String(entry.dir).trim()) {
      extras.push(entry);
    }
  };

  if (Array.isArray(serverRuntime.extraBackupDirs)) {
    for (const e of serverRuntime.extraBackupDirs) pushExtra(e);
  }
  const envExtra = String(process.env.ALKAMEL_EXTRA_BACKUPS_DIR || '').trim();
  if (envExtra) {
    for (const seg of envExtra.split(path.delimiter).map((s) => s.trim()).filter(Boolean)) {
      pushExtra({ dir: seg, label: 'مسار نسخ احتياطي مخصص', includeSubdirs: true });
    }
  }

  const dbParent = activeDbPath ? path.dirname(activeDbPath) : '';
  if (dbParent) {
    pushExtra({ dir: path.join(dbParent, 'backups'), label: 'نسخ مجلد قاعدة البيانات', includeSubdirs: true });
    pushExtra({ dir: dbParent, label: 'مجلد قاعدة البيانات', matchOnlyAlkamel: true, includeSubdirs: false });
  }

  // Only probe sibling/legacy workspace paths when running in standard runtime mode (never bleed into isolated /tmp tests)
  const isDefaultRuntimeBackups = path.resolve(activeBackupsDir || BACKUPS_DIR) === path.resolve(BACKUPS_DIR);
  if (isDefaultRuntimeBackups) {
    const parentOfRuntime = path.dirname(RUNTIME_DIR);
    pushExtra({ dir: path.join(RUNTIME_DIR, 'backups'), label: 'مجلد التشغيل (backups)', includeSubdirs: true });
    pushExtra({ dir: path.join(RUNTIME_DIR, 'backup'), label: 'مجلد احتياطي سابق (backup)', includeSubdirs: true });
    pushExtra({ dir: path.join(RUNTIME_DIR, 'data', 'backups'), label: 'مسار البيانات (data/backups)', includeSubdirs: true });
    pushExtra({ dir: path.join(APP_DIR, 'backups'), label: 'مسار التطبيق (backups)', includeSubdirs: true });
    pushExtra({ dir: path.join(APP_DIR, 'backup'), label: 'مسار التطبيق الاحتياطي (backup)', includeSubdirs: true });
    pushExtra({ dir: path.join(APP_DIR, 'data', 'backups'), label: 'مسار بيانات التطبيق (data/backups)', includeSubdirs: true });
    pushExtra({ dir: path.join(process.cwd(), 'backups'), label: 'مجلد التشغيل الحالي (backups)', includeSubdirs: true });
    pushExtra({ dir: path.join(parentOfRuntime, 'backups'), label: 'مسار احتياطي مجاور (backups)', includeSubdirs: true });
    pushExtra({ dir: path.join(parentOfRuntime, 'majalat-alkamel-release', 'backups'), label: 'مسار حزمة الإصدار (backups)', includeSubdirs: true });
    pushExtra({ dir: path.join(parentOfRuntime, 'majalat-alkamel-server', 'backups'), label: 'مسار السيرفر السابق (backups)', includeSubdirs: true });
    pushExtra({ dir: RUNTIME_DIR, label: 'مجلد التشغيل الرئيسي', matchOnlyAlkamel: true, includeSubdirs: false });
  }

  return extras;
}

function listDiscoveredBackupSnapshots() {
  const extraDirs = getBackupDiscoveryDirs();
  const snapshots = listBackupSnapshots(activeBackupsDir, {
    extraDirs,
    includeSubdirs: true,
    excludePaths: activeDbPath ? [activeDbPath] : []
  });
  const roots = normalizeBackupRootEntries(activeBackupsDir, extraDirs).filter((r) => {
    try { return fs.existsSync(r.dir) && fs.statSync(r.dir).isDirectory(); } catch (_e) { return false; }
  });
  return {
    snapshots,
    extraDirs,
    scannedDirs: roots.map((r) => ({
      id: r.id,
      dir: r.dir,
      label: r.label,
      isPrimaryDir: r.isPrimaryDir
    }))
  };
}

// ============================================================================
// 1b. In-Memory TTL Query, Counter & Pagination Helpers (Auto-Invalidated)
// ============================================================================
const QUERY_CACHE_DEFAULT_TTL_MS = 45000;
const QUERY_CACHE_MAX_ENTRIES = 640;
const FS_EXISTS_CACHE_TTL_MS = 60000;
const FS_EXISTS_CACHE_MAX_ENTRIES = 8000;
const queryCacheStore = new Map();
const fsExistsCache = new Map();
let queryCacheVersion = 1;
let mediaAssetRevision = Date.now();

function bumpMediaAssetRevision() {
  const now = Date.now();
  mediaAssetRevision = now > mediaAssetRevision ? now : (mediaAssetRevision + 1);
  return mediaAssetRevision;
}

function getCachedQuery(key, loader, ttlMs = QUERY_CACHE_DEFAULT_TTL_MS) {
  const now = Date.now();
  const entry = queryCacheStore.get(key);
  if (entry && entry.expiresAt > now) {
    return entry.value;
  }
  const value = loader();
  if (queryCacheStore.size >= QUERY_CACHE_MAX_ENTRIES) {
    const oldestKey = queryCacheStore.keys().next().value;
    if (oldestKey !== undefined) queryCacheStore.delete(oldestKey);
  }
  queryCacheStore.set(key, { value, expiresAt: now + Math.max(1000, Number(ttlMs) || QUERY_CACHE_DEFAULT_TTL_MS) });
  return value;
}

function invalidateQueryCacheSilent(prefix = '') {
  if (!prefix) {
    queryCacheStore.clear();
    return queryCacheVersion;
  }
  for (const key of queryCacheStore.keys()) {
    if (String(key).startsWith(prefix)) {
      queryCacheStore.delete(key);
    }
  }
  return queryCacheVersion;
}

function invalidateQueryCache(prefix = '') {
  queryCacheVersion += 1;
  return invalidateQueryCacheSilent(prefix);
}

function invalidatePortalDataCaches({ bumpAssets = false, clearFs = true } = {}) {
  if (bumpAssets) {
    bumpMediaAssetRevision();
  }
  if (clearFs) {
    fsExistsCache.clear();
  }
  invalidateQueryCache();
  try { invalidateSearchCache(); } catch (_e) { /* ignore */ }
  return queryCacheVersion;
}

function getCachedSetting(key, fallback = '') {
  if (!db) return fallback;
  return getCachedQuery(`setting:${key}`, () => getSetting(db, key, fallback), 30000);
}

function cachedFileExists(filePath) {
  const target = String(filePath || '');
  if (!target) return false;
  const now = Date.now();
  const hit = fsExistsCache.get(target);
  if (hit && hit.expiresAt > now) return hit.exists;
  let exists = false;
  try {
    exists = fs.existsSync(target);
  } catch (_e) {
    exists = false;
  }
  if (fsExistsCache.size >= FS_EXISTS_CACHE_MAX_ENTRIES) {
    const oldest = fsExistsCache.keys().next().value;
    if (oldest !== undefined) fsExistsCache.delete(oldest);
  }
  fsExistsCache.set(target, { exists, expiresAt: now + FS_EXISTS_CACHE_TTL_MS });
  return exists;
}

function applyListPagination(list, reqQuery = {}, { pageParam = 'page', limitParam = 'limit', offsetParam = 'offset', maxLimit = 250 } = {}) {
  const arr = Array.isArray(list) ? list : [];
  const total = arr.length;
  const rawLimit = reqQuery?.[limitParam];
  const rawPage = reqQuery?.[pageParam];
  const rawOffset = reqQuery?.[offsetParam];
  const hasExplicitPaging = (rawLimit !== undefined && String(rawLimit).trim() !== '')
    || (rawPage !== undefined && String(rawPage).trim() !== '')
    || (rawOffset !== undefined && String(rawOffset).trim() !== '');

  if (!hasExplicitPaging) {
    return {
      items: arr,
      pagination: {
        page: 1,
        limit: total || 36,
        offset: 0,
        total,
        totalPages: 1,
        hasMore: false,
        returned: total
      }
    };
  }

  const parsedLimit = Number.parseInt(String(rawLimit ?? '36'), 10);
  const limit = Number.isFinite(parsedLimit) && parsedLimit > 0
    ? Math.min(maxLimit, Math.max(1, parsedLimit))
    : 36;
  const parsedPage = Number.parseInt(String(rawPage ?? '1'), 10);
  const page = Number.isFinite(parsedPage) && parsedPage > 0 ? parsedPage : 1;
  const parsedOffset = rawOffset !== undefined && String(rawOffset).trim() !== ''
    ? Number.parseInt(String(rawOffset), 10)
    : (page - 1) * limit;
  const offset = Number.isFinite(parsedOffset) && parsedOffset >= 0 ? parsedOffset : 0;
  const sliced = arr.slice(offset, offset + limit);
  const totalPages = Math.max(1, Math.ceil(total / limit));
  const currentPage = Math.floor(offset / limit) + 1;

  return {
    items: sliced,
    pagination: {
      page: currentPage,
      limit,
      offset,
      total,
      totalPages,
      hasMore: offset + sliced.length < total,
      returned: sliced.length
    }
  };
}

function recordClientActivity(req) {
  const ip = extractClientIp(req);
  if (!ip) return;
  const now = Date.now();
  serverRuntime.recentClients.set(ip, now);

  const ua = String(req.headers?.['user-agent'] || '').slice(0, 160);
  const deviceHash = crypto.createHash('sha1').update(`${ip}|${ua}`).digest('hex').slice(0, 12);
  const deviceKey = `dev:${deviceHash}`;
  serverRuntime.recentDevices.set(deviceKey, {
    deviceKey,
    ip,
    deviceLabel: classifyUserAgent(ua),
    lastPath: String(req.path || req.originalUrl || '/').slice(0, 80),
    lastSeenMs: now
  });

  // Prune clients inactive for > 5 minutes when map grows
  if (serverRuntime.recentClients.size > 128) {
    const cutoff = now - 5 * 60 * 1000;
    for (const [k, ts] of serverRuntime.recentClients.entries()) {
      if (ts < cutoff) serverRuntime.recentClients.delete(k);
    }
  }
  if (serverRuntime.recentDevices.size > 200) {
    const cutoff = now - 5 * 60 * 1000;
    for (const [k, rec] of serverRuntime.recentDevices.entries()) {
      if (rec.lastSeenMs < cutoff) serverRuntime.recentDevices.delete(k);
    }
  }
}

function getRecentActiveDevices(nowMs = Date.now(), windowMs = 5 * 60 * 1000) {
  const cutoff = nowMs - windowMs;
  const list = [];
  for (const [k, rec] of serverRuntime.recentDevices.entries()) {
    if (rec.lastSeenMs >= cutoff) list.push(rec);
    else serverRuntime.recentDevices.delete(k);
  }
  return list;
}

function getRecentActiveClientsCount(windowMs = 5 * 60 * 1000) {
  const cutoff = Date.now() - windowMs;
  let count = 0;
  for (const [k, ts] of serverRuntime.recentClients.entries()) {
    if (ts >= cutoff) count += 1;
    else serverRuntime.recentClients.delete(k);
  }
  return count;
}

const reportsService = createReportsService({
  getDb: () => db,
  getRuntimeState: () => ({
    ...serverRuntime,
    primaryLanUrl: getPrimaryServerUrl(),
    configuredHost: getConfiguredHost()
  }),
  getActiveDevices: (nowMs) => getRecentActiveDevices(nowMs),
  getOnlineChatUsers: () => (chatEngine && typeof chatEngine.getOnlineUsers === 'function' ? chatEngine.getOnlineUsers() : []),
  getLogStats: () => logger.getLogStats(),
  getLogsDir: () => serverRuntime.logsDir || LOGS_DIR,
  uploadsDir: UPLOADS_DIR,
  getBackupsDir: () => activeBackupsDir,
  getDbPath: () => activeDbPath,
  moviesRootPath: MOVIES_ROOT_PATH,
  defaultMoviesScanPath: DEFAULT_MOVIES_SCAN_PATH,
  listBackups: () => {
    try {
      return listDiscoveredBackupSnapshots().snapshots;
    } catch (_e) {
      return [];
    }
  }
});

// ============================================================================
// 2. Real Byte-Rate Bandwidth Throttler (Token Bucket, Bytes/ms Precision)
// ============================================================================
class RateLimitStream extends Transform {
  constructor(kbps) {
    super();
    const safeKbps = Math.max(1, Number(kbps || 0));
    this.rateKbps = safeKbps;
    this.bytesPerSecond = safeKbps * 1024;
    this.bytesPerMs = this.bytesPerSecond / 1000;
    // Smooth sub-chunk pacing (~80ms chunks, 1KB–16KB)
    this.sliceBytes = Math.min(16 * 1024, Math.max(1024, Math.floor(this.bytesPerSecond / 12)));
    // Tight burst capacity (~160ms max, capped at 32KB) so both 206 Range chunks & Downloads obey KB/s accurately
    this.bucketCapacity = Math.max(this.sliceBytes, Math.min(32 * 1024, Math.floor(this.bytesPerSecond / 6)));
    // Start with one small slice for instant video header/seek responsiveness without bypassing throttling
    this.tokens = Math.min(this.sliceBytes, this.bucketCapacity);
    this.lastRefillNs = process.hrtime.bigint();
    this._timer = null;
    this._pendingCb = null;
  }

  _refillTokens() {
    const nowNs = process.hrtime.bigint();
    const elapsedMs = Number(nowNs - this.lastRefillNs) / 1e6;
    if (elapsedMs > 0) {
      this.tokens = Math.min(this.bucketCapacity, this.tokens + elapsedMs * this.bytesPerMs);
      this.lastRefillNs = nowNs;
    }
  }

  _transform(chunk, _encoding, callback) {
    if (this.destroyed || !chunk || chunk.length === 0) {
      return callback();
    }
    let offset = 0;
    this._pendingCb = callback;

    const finishChunk = () => {
      const cb = this._pendingCb;
      this._pendingCb = null;
      if (cb) cb();
    };

    const pump = () => {
      this._timer = null;
      if (this.destroyed) {
        return finishChunk();
      }
      if (offset >= chunk.length) {
        return finishChunk();
      }

      this._refillTokens();
      const sliceEnd = Math.min(offset + this.sliceBytes, chunk.length);
      const slice = chunk.subarray(offset, sliceEnd);

      if (this.tokens >= slice.length) {
        this.tokens -= slice.length;
        offset = sliceEnd;
        const canContinue = this.push(slice);
        if (offset >= chunk.length) {
          return finishChunk();
        }
        if (canContinue) {
          setImmediate(pump);
        } else {
          this._timer = setTimeout(pump, 10);
        }
      } else {
        const deficitBytes = slice.length - this.tokens;
        const waitMs = Math.max(5, Math.ceil(deficitBytes / this.bytesPerMs));
        this._timer = setTimeout(pump, waitMs);
      }
    };

    pump();
  }

  _destroy(err, callback) {
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
    this._pendingCb = null;
    callback(err);
  }
}

// ============================================================================
// 3. LAN IPv4 Detection & Configured Server URL Helpers (10.10.10.10 default)
// ============================================================================
function getConfiguredHost() {
  if (db) {
    return sanitizeHost(getSetting(db, 'server_host', serverRuntime.configuredHost), serverRuntime.configuredHost);
  }
  return serverRuntime.configuredHost;
}

function getLanAddresses() {
  return collectLanAddresses(serverRuntime.port, getConfiguredHost());
}

function getPrimaryServerUrl() {
  const configuredHost = getConfiguredHost();
  const lanList = getLanAddresses();
  const exactMatch = lanList.find((item) => item.address === configuredHost);
  if (exactMatch) return exactMatch.url;
  const bestLan = lanList.find((item) => item && item.address && item.address !== '0.0.0.0' && item.address !== '127.0.0.1' && !item.address.startsWith('169.254.'));
  if ((!configuredHost || configuredHost === '0.0.0.0' || configuredHost === '::') && bestLan) {
    return bestLan.url;
  }
  return formatServerUrl(configuredHost, serverRuntime.port);
}

function getTargetPostersDir() {
  const dir = activePostersDir || POSTERS_DIR;
  try { fs.mkdirSync(dir, { recursive: true }); } catch (_e) { /* ignore */ }
  return dir;
}

function savePosterBuffer(buffer, mimeOrExt = 'jpg', prefix = 'poster') {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || []);
  if (buf.length === 0) throw new Error('ملف الصورة فارغ.');
  if (buf.length > 6 * 1024 * 1024) throw new Error('حجم الصورة يتجاوز 6 ميجابايت.');

  let ext = String(mimeOrExt || '').toLowerCase().trim();
  if (ext.includes('/')) ext = ext.split('/').pop();
  ext = ext.replace(/^\./, '');
  if (ext === 'jpeg') ext = 'jpg';
  if (!['png', 'jpg', 'webp', 'gif'].includes(ext)) {
    // Infer from magic bytes when MIME/extension is omitted
    if (hasValidImageMagicBytes(buf, 'png')) ext = 'png';
    else if (hasValidImageMagicBytes(buf, 'jpg')) ext = 'jpg';
    else if (hasValidImageMagicBytes(buf, 'webp')) ext = 'webp';
    else if (hasValidImageMagicBytes(buf, 'gif')) ext = 'gif';
    else throw new Error('صيغة الصورة غير مدعومة (استخدم JPG أو PNG أو WEBP).');
  }
  if (!hasValidImageMagicBytes(buf, ext)) {
    throw new Error('محتوى الصورة غير صالح أو لا يطابق الصيغة المحددة.');
  }
  const safePrefix = String(prefix).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 20) || 'poster';
  const fileName = `${safePrefix}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}.${ext}`;
  const targetDir = getTargetPostersDir();
  fs.writeFileSync(path.join(targetDir, fileName), buf);
  return fileName;
}

function resolveUploadedPosterFileName(rawFileName) {
  const safe = path.basename(String(rawFileName || '').trim().replace(/\\/g, '/'));
  if (!safe || safe !== String(rawFileName || '').trim() || !/^[a-zA-Z0-9._-]+\.(png|jpe?g|webp|gif)$/i.test(safe)) {
    throw new Error('اسم ملف الصورة المرفوعة غير صالح.');
  }
  const activeFull = path.resolve(getTargetPostersDir(), safe);
  const defaultFull = path.resolve(POSTERS_DIR, safe);
  const existsActive = activeFull.startsWith(path.resolve(getTargetPostersDir()) + path.sep) && fs.existsSync(activeFull);
  const existsDefault = defaultFull.startsWith(path.resolve(POSTERS_DIR) + path.sep) && fs.existsSync(defaultFull);
  if (!existsActive && !existsDefault) {
    throw new Error('ملف الصورة المرفوعة غير موجود على الخادم.');
  }
  return safe;
}

function extractMultipartFile(rawBody, contentTypeHeader) {
  const ct = String(contentTypeHeader || '');
  const m = ct.match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
  if (!m) return null;
  const boundary = m[1] || m[2];
  if (!boundary || !Buffer.isBuffer(rawBody) || rawBody.length === 0) return null;

  const sep = Buffer.from(`--${boundary}`, 'latin1');
  const headerEnd = Buffer.from('\r\n\r\n', 'latin1');
  let pos = rawBody.indexOf(sep);
  while (pos !== -1) {
    const partStart = pos + sep.length;
    if (rawBody[partStart] === 45 && rawBody[partStart + 1] === 45) break; // -- closing boundary
    const nextPos = rawBody.indexOf(sep, partStart);
    if (nextPos === -1) break;
    const sliceStart = (rawBody[partStart] === 13 && rawBody[partStart + 1] === 10) ? partStart + 2 : partStart;
    const hEnd = rawBody.indexOf(headerEnd, sliceStart);
    if (hEnd !== -1 && hEnd < nextPos) {
      const headersText = rawBody.subarray(sliceStart, hEnd).toString('utf8');
      const dispMatch = headersText.match(/content-disposition:\s*[^\r\n]*filename="([^"]*)"/i);
      if (dispMatch) {
        const mimeMatch = headersText.match(/content-type:\s*([^\r\n;]+)/i);
        let dataEnd = nextPos;
        if (dataEnd >= 2 && rawBody[dataEnd - 2] === 13 && rawBody[dataEnd - 1] === 10) {
          dataEnd -= 2;
        }
        return {
          fileName: dispMatch[1] || 'poster.jpg',
          mimeType: mimeMatch ? mimeMatch[1].trim().toLowerCase() : '',
          buffer: rawBody.subarray(hEnd + 4, dataEnd)
        };
      }
    }
    pos = nextPos;
  }
  return null;
}

function saveBase64Poster(dataUrl, prefix = 'poster') {
  const raw = String(dataUrl || '').trim();
  const match = raw.match(/^data:image\/(png|jpeg|jpg|webp|gif);base64,([A-Za-z0-9+/=\s]+)$/i);
  if (!match) throw new Error('صيغة الصورة غير مدعومة (استخدم JPG أو PNG أو WEBP).');
  const ext = match[1].toLowerCase() === 'jpeg' ? 'jpg' : match[1].toLowerCase();
  const buffer = Buffer.from(match[2].replace(/\s+/g, ''), 'base64');
  return savePosterBuffer(buffer, ext, prefix);
}

function deletePosterFile(fileName) {
  if (!fileName) return;
  const safe = path.basename(String(fileName));
  for (const baseDir of [activePostersDir, POSTERS_DIR]) {
    if (!baseDir) continue;
    const resolvedBase = path.resolve(baseDir);
    const full = path.resolve(resolvedBase, safe);
    if (full.startsWith(resolvedBase + path.sep) && fs.existsSync(full)) {
      try { fs.unlinkSync(full); } catch (_e) { /* ignore */ }
    }
  }
}

function saveBase64Avatar(dataUrl, prefix = 'usr') {
  const raw = String(dataUrl || '').trim();
  const match = raw.match(/^data:image\/(png|jpeg|jpg|webp|gif);base64,([A-Za-z0-9+/=\s]+)$/i);
  if (!match) throw new Error('صيغة الصورة الشخصية غير مدعومة (استخدم JPG أو PNG أو WEBP).');
  const ext = match[1].toLowerCase() === 'jpeg' ? 'jpg' : match[1].toLowerCase();
  const buffer = Buffer.from(match[2].replace(/\s+/g, ''), 'base64');
  if (buffer.length === 0) throw new Error('الصورة الشخصية فارغة.');
  if (buffer.length > 4 * 1024 * 1024) throw new Error('حجم الصورة الشخصية يتجاوز 4 ميجابايت.');
  if (!hasValidImageMagicBytes(buffer, ext)) {
    throw new Error('محتوى الصورة الشخصية غير صالح أو لا يطابق الصيغة المحددة.');
  }
  const safePrefix = String(prefix).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 16) || 'usr';
  const fileName = `${safePrefix}_${Date.now()}_${crypto.randomBytes(6).toString('hex')}.${ext}`;
  const baseDir = path.resolve(AVATARS_DIR);
  const fullPath = path.resolve(baseDir, fileName);
  if (!fullPath.startsWith(baseDir + path.sep)) {
    throw new Error('مسار الصورة الشخصية غير مسموح به.');
  }
  fs.writeFileSync(fullPath, buffer);
  return fileName;
}

function deleteAvatarFile(fileName) {
  if (!fileName) return;
  const baseDir = path.resolve(AVATARS_DIR);
  const full = path.resolve(baseDir, path.basename(String(fileName)));
  if (full.startsWith(baseDir + path.sep) && fs.existsSync(full)) {
    try { fs.unlinkSync(full); } catch (_e) { /* ignore */ }
  }
}

const ALLOWED_UPLOAD_EXTS = new Set([
  '.jpg', '.jpeg', '.png', '.webp', '.gif',
  '.pdf', '.txt', '.md', '.csv', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
  '.zip', '.rar', '.7z', '.apk',
  '.mp3', '.m4a', '.wav', '.ogg', '.aac',
  '.mp4', '.webm', '.mov', '.m4v', '.mkv', '.avi', '.rm', '.rmvb', '.mpg', '.mpeg'
]);

function saveUploadedItemFile(dataUrl, originalName = '') {
  const raw = String(dataUrl || '').trim();
  const match = raw.match(/^data:([a-zA-Z0-9.+/-]+)(?:;[^,]*)?;base64,([A-Za-z0-9+/=\s]+)$/);
  if (!match) {
    throw new Error('صيغة الملف المرفوع غير صالحة.');
  }
  const mime = String(match[1] || '').toLowerCase();
  const buffer = Buffer.from(match[2].replace(/\s+/g, ''), 'base64');
  if (buffer.length === 0) throw new Error('الملف المرفوع فارغ.');
  if (buffer.length > 20 * 1024 * 1024) {
    throw new Error('حجم الملف المرفوع يتجاوز الحد المسموح عبر المتصفح (20 ميجابايت). للملفات الأكبر اربط مسارها مباشرة على القرص.');
  }

  let ext = path.extname(path.basename(String(originalName || '').trim())).toLowerCase();
  if (!ext) {
    const mimeToExt = {
      'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif',
      'application/pdf': '.pdf', 'text/plain': '.txt', 'application/zip': '.zip',
      'video/mp4': '.mp4', 'video/webm': '.webm', 'video/x-msvideo': '.avi', 'video/mpeg': '.mpeg',
      'application/vnd.rn-realmedia': '.rm', 'video/vnd.rn-realvideo': '.rmvb',
      'audio/mpeg': '.mp3', 'audio/ogg': '.ogg'
    };
    ext = mimeToExt[mime] || '';
  }
  if (!ALLOWED_UPLOAD_EXTS.has(ext)) {
    throw new Error(`نوع الملف (${ext || mime}) غير مسموح رفعه عبر المتصفح لأسباب أمنية.`);
  }

  const fileName = `item_${Date.now()}_${crypto.randomBytes(6).toString('hex')}${ext}`;
  const baseDir = path.resolve(FILES_UPLOAD_DIR);
  const targetPath = path.resolve(baseDir, fileName);
  if (!targetPath.startsWith(baseDir + path.sep)) {
    throw new Error('مسار حفظ الملف غير مصرح به.');
  }
  fs.mkdirSync(baseDir, { recursive: true });
  fs.writeFileSync(targetPath, buffer);
  return {
    fullPath: targetPath,
    fileSize: buffer.length,
    extension: ext,
    mimeType: getMimeType(targetPath)
  };
}

function deleteManagedUploadedFile(fullPath) {
  if (!fullPath) return;
  try {
    const baseDir = path.resolve(FILES_UPLOAD_DIR);
    const resolved = path.resolve(fullPath);
    if (resolved.startsWith(baseDir + path.sep) && fs.existsSync(resolved)) {
      fs.unlinkSync(resolved);
    }
  } catch (_e) { /* ignore */ }
}

function validateSafeExternalUrl(rawUrl) {
  const clean = String(rawUrl || '').trim();
  if (!clean) return '';
  let parsed;
  try {
    parsed = new URL(clean);
  } catch (_e) {
    throw new Error('الرابط غير صالح. يجب أن يبدأ بـ http:// أو https://');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('يُسمح فقط بروابط http:// أو https:// لأسباب أمنية.');
  }
  return parsed.href;
}

function sanitizeAclList(raw) {
  if (!Array.isArray(raw)) return [];
  const validRoleSet = new Set(Object.keys(ROLE_PERMISSIONS));
  const out = [];
  for (const entry of raw) {
    const val = String(entry || '').trim().toLowerCase();
    if (!val) continue;
    if (validRoleSet.has(val) || /^user:[a-z0-9._-]{3,32}$/.test(val) || /^uid:\d+$/.test(val)) {
      if (!out.includes(val)) out.push(val);
    }
  }
  return out;
}

function isSectionEffectivelyHidden(sectionRow) {
  if (!sectionRow) return true;
  if (sectionRow.is_hidden) return true;
  let parentId = sectionRow.parent_id;
  let guard = 0;
  while (parentId && guard < 25) {
    const p = db.prepare('SELECT id, parent_id, is_hidden FROM sections WHERE id = ?').get(parentId);
    if (!p || p.is_hidden) return true;
    parentId = p.parent_id;
    guard++;
  }
  return false;
}

function collectVisibleSectionSubtreeIds(rootSectionId) {
  const ids = [];
  const visited = new Set();
  const queue = [Number(rootSectionId)];
  while (queue.length > 0) {
    const sid = queue.shift();
    if (!Number.isInteger(sid) || visited.has(sid)) continue;
    const sec = db.prepare('SELECT id, parent_id, is_hidden FROM sections WHERE id = ?').get(sid);
    if (!sec || sec.is_hidden) continue;
    visited.add(sid);
    ids.push(sid);
    const children = db.prepare('SELECT id FROM sections WHERE parent_id = ? AND is_hidden = 0 ORDER BY sort_order ASC, id ASC').all(sid);
    for (const ch of children) queue.push(Number(ch.id));
  }
  return ids;
}

function wouldCreateSectionCycle(sectionId, candidateParentId) {
  if (!candidateParentId) return false;
  if (Number(sectionId) === Number(candidateParentId)) return true;
  let cursor = Number(candidateParentId);
  let guard = 0;
  while (cursor && guard < 30) {
    if (cursor === Number(sectionId)) return true;
    const row = db.prepare('SELECT parent_id FROM sections WHERE id = ?').get(cursor);
    cursor = row && row.parent_id ? Number(row.parent_id) : 0;
    guard++;
  }
  return false;
}

function getNewBadgeWindowMs() {
  const days = Math.max(1, Number.parseInt(getSetting(db, 'new_badge_days', '7'), 10) || 7);
  return days * 24 * 60 * 60 * 1000;
}

function isTimestampNew(activityMs, fallbackIso) {
  if (getSetting(db, 'show_new_badge', '1') === '0') return false;
  const ts = Math.max(Number(activityMs || 0), parseIsoMs(fallbackIso));
  if (!ts) return false;
  return (Date.now() - ts) <= getNewBadgeWindowMs();
}

function getProtectedServerDirs() {
  const dirs = [
    path.resolve(BACKUPS_DIR),
    path.resolve(activeBackupsDir || BACKUPS_DIR),
    path.resolve(LOGS_DIR),
    path.dirname(path.resolve(PID_FILE)),
    path.join(APP_DIR, 'config'),
    path.join(APP_DIR, 'database'),
    path.join(APP_DIR, 'lib'),
    path.join(APP_DIR, 'scripts'),
    path.join(APP_DIR, 'server'),
    path.join(APP_DIR, 'node_modules')
  ];
  const dbDir = path.dirname(path.resolve(DB_PATH));
  if (dbDir !== path.resolve(RUNTIME_DIR) && dbDir !== path.resolve(APP_DIR)) {
    dirs.push(dbDir);
  }
  return dirs;
}

function getAllowedDownloadExtensionsSetting() {
  return getCachedSetting('allowed_download_extensions', DEFAULT_ALLOWED_DOWNLOAD_EXTENSIONS.join(','));
}

function isDiskPathAuthorized(targetPath) {
  const norm = normalizeDiskPath(targetPath);
  if (!norm || isBlockedSystemPath(norm)) return false;

  const protectedDirs = getProtectedServerDirs();
  if (isSensitiveServerFile(norm, protectedDirs)) return false;
  if (activeDbPath && path.resolve(norm) === path.resolve(activeDbPath)) return false;

  // Managed uploaded files inside FILES_UPLOAD_DIR are always strictly confined and authorized
  const uploadsBase = path.resolve(FILES_UPLOAD_DIR);
  const resolvedNorm = path.resolve(norm);
  if (resolvedNorm.startsWith(uploadsBase + path.sep)) {
    const realTarget = resolveRealPathSafe(resolvedNorm);
    if (!realTarget) return false;
    const realResolved = path.resolve(realTarget);
    if (isSensitiveServerFile(realResolved, protectedDirs)) return false;
    return realResolved.startsWith(uploadsBase + path.sep);
  }

  if (!isWithinAllowedEnvRoots(norm)) return false;

  // Resolve symlinks/junctions so symlinks can NEVER escape into system or sensitive directories
  const realTarget = resolveRealPathSafe(norm) || norm;
  const checkTarget = normalizeDiskPath(realTarget);
  if (!checkTarget || isBlockedSystemPath(checkTarget) || !isWithinAllowedEnvRoots(checkTarget)) return false;
  if (isSensitiveServerFile(checkTarget, protectedDirs)) return false;

  // Check if path sits inside any configured section scan path (both raw & realpath must stay inside root)
  const allSections = db.prepare('SELECT scan_paths_json FROM sections').all();
  for (const s of allSections) {
    for (const p of parseScanPaths(s.scan_paths_json)) {
      const realRoot = resolveRealPathSafe(p) || p;
      if (isPathInsideRoot(norm, p) && isPathInsideRoot(checkTarget, realRoot)) return true;
    }
  }

  // For explicit manual items, reject symlinks pointing to a different path outside scan roots
  const targetKey = canonicalPathKey(norm);
  const realTargetKey = canonicalPathKey(checkTarget);
  if (targetKey !== realTargetKey) return false;

  const manualItems = db.prepare("SELECT full_path FROM library_items WHERE full_path != ''").all();
  return manualItems.some((m) => {
    const manualKey = canonicalPathKey(m.full_path);
    return manualKey === targetKey;
  });
}

// ============================================================================
// 4. First-Boot Seeding (Matches Preview Tree Structure with Real Disk Folders)
// ============================================================================
function bootstrapInitialData() {
  // Seed admin from .env if provided and no admins exist yet
  const adminCount = db.prepare('SELECT COUNT(*) AS cnt FROM admin_users').get();
  if (!adminCount || adminCount.cnt === 0) {
    const envUser = String(process.env.ADMIN_USERNAME || 'admin').trim() || 'admin';
    const envPass = String(process.env.ADMIN_PASSWORD || '').trim();
    if (envPass.length >= 4) {
      const { salt, hash } = hashPassword(envPass);
      db.prepare(`
        INSERT INTO admin_users (username, display_name, role, password_salt, password_hash, is_active)
        VALUES (?, 'المدير العام', 'admin', ?, ?, 1)
      `).run(envUser, salt, hash);
    }
  }

  // Seed starter sections matching the interactive preview if sections table is empty
  const secCount = db.prepare('SELECT COUNT(*) AS cnt FROM sections').get();
  if (secCount && secCount.cnt > 0) return;

  const starterDirs = [
    path.join(DEFAULT_LIBRARY_DIR, 'الواحة الإسلامية'),
    path.join(DEFAULT_LIBRARY_DIR, 'المسيرة القرآنية'),
    path.join(DEFAULT_LIBRARY_DIR, 'مسلسلات', 'مسلسلات عربية', 'رمضانية 2026'),
    path.join(DEFAULT_LIBRARY_DIR, 'مسلسلات', 'مسلسلات تركية'),
    path.join(DEFAULT_LIBRARY_DIR, 'مسلسلات', 'مسلسلات أجنبية'),
    path.join(DEFAULT_LIBRARY_DIR, 'برامج وألعاب', 'تطبيقات أندرويد APK'),
    path.join(DEFAULT_LIBRARY_DIR, 'برامج وألعاب', 'برامج كمبيوتر Windows'),
    path.join(DEFAULT_LIBRARY_DIR, 'مقالات وتقارير')
  ];
  for (const d of starterDirs) fs.mkdirSync(d, { recursive: true });

  const guideFile = path.join(DEFAULT_LIBRARY_DIR, 'مقالات وتقارير', 'دليل تشغيل استراحة الكامل.txt');
  if (!fs.existsSync(guideFile)) {
    fs.writeFileSync(
      guideFile,
      [
        'مرحباً بكم في منصة استراحة الكامل المحلية!',
        '',
        'تتيح لك استراحة الكامل تصفح المجلدات الهرمية ومشاهدة الأفلام والمسلسلات وتحميل البرامج بسرعة الشبكة المحلية الكاملة.',
        '',
        'لإدارة الأقسام والمجلدات:',
        '1. ادخل إلى لوحة الإدارة عبر /admin وسجّل الدخول.',
        '2. افتح قسم «ترتيب الأقسام» (/admin/sections) لربط أقسامك بمسارات قرص Windows مثل H:\\افلام\\افلام عربي\\2025 عربي.',
        '3. قسم «أفلام» مربوط تلقائياً بمسار قرص ADATA (H:\\افلام\\افلام عربي\\2025 عربي) مع تفعيل الفحص التلقائي والإضافة اليدوية معاً.',
        '4. للمشاهدة السلسة على الجوال والحاسوب، استخدم المشغل المدمج المزوّد بوضع ملء الشاشة وأزرار السابق/التالي والتحميل المباشر.'
      ].join('\n'),
      'utf8'
    );
  }

  const insertSec = db.prepare(`
    INSERT INTO sections (
      parent_id, name, subtitle, section_type, gradient, icon,
      scan_paths_json, auto_scan_enabled, content_mode, sort_order
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const runSeed = db.transaction(() => {
    const moviesRootId = insertSec.run(
      null, 'أفلام', 'مكتبة الأفلام', 'movies',
      'from-sky-700 via-slate-900 to-slate-950', 'film',
      JSON.stringify(MOVIES_ROOT_PATH ? [MOVIES_ROOT_PATH] : []), 1, 'both', 0
    ).lastInsertRowid;

    if (DEFAULT_MOVIES_SCAN_PATH && canonicalPathKey(DEFAULT_MOVIES_SCAN_PATH) !== canonicalPathKey(MOVIES_ROOT_PATH)) {
      insertSec.run(
        moviesRootId, 'أفلام عربي 2025', 'أفلام عربية', 'movies',
        'from-cyan-700 via-slate-900 to-slate-950', 'film',
        JSON.stringify([DEFAULT_MOVIES_SCAN_PATH]), 1, 'both', 0
      );
    }

    insertSec.run(
      null, 'الواحة الإسلامية', 'قسم رئيسي', 'audio',
      'from-amber-700 via-indigo-950 to-slate-950', 'mosque',
      JSON.stringify([path.join(DEFAULT_LIBRARY_DIR, 'الواحة الإسلامية')]), 1, 'both', 1
    );
    insertSec.run(
      null, 'المسيرة القرآنية', 'قسم رئيسي', 'video',
      'from-stone-700 via-red-950 to-slate-950', 'book',
      JSON.stringify([path.join(DEFAULT_LIBRARY_DIR, 'المسيرة القرآنية')]), 1, 'both', 2
    );

    const seriesId = insertSec.run(
      null, 'مسلسلات', 'قسم رئيسي', 'main',
      'from-orange-700 via-amber-950 to-slate-950', 'tv',
      '[]', 0, 'both', 3
    ).lastInsertRowid;

    insertSec.run(
      seriesId, 'مسلسلات عربية', 'مسلسلات', 'series',
      'from-orange-600 via-red-950 to-slate-950', 'moon',
      JSON.stringify([path.join(DEFAULT_LIBRARY_DIR, 'مسلسلات', 'مسلسلات عربية')]), 1, 'both', 0
    );
    insertSec.run(
      seriesId, 'مسلسلات تركية', 'مسلسلات', 'series',
      'from-amber-600 via-red-900 to-slate-950', 'crown',
      JSON.stringify([path.join(DEFAULT_LIBRARY_DIR, 'مسلسلات', 'مسلسلات تركية')]), 1, 'both', 1
    );
    insertSec.run(
      seriesId, 'مسلسلات أجنبية', 'مسلسلات', 'series',
      'from-yellow-700 via-slate-900 to-slate-950', 'globe',
      JSON.stringify([path.join(DEFAULT_LIBRARY_DIR, 'مسلسلات', 'مسلسلات أجنبية')]), 1, 'both', 2
    );

    insertSec.run(
      null, 'برامج وألعاب', 'قسم رئيسي', 'apps',
      'from-emerald-700 via-cyan-950 to-slate-950', 'gamepad',
      JSON.stringify([path.join(DEFAULT_LIBRARY_DIR, 'برامج وألعاب')]), 1, 'both', 4
    );

    insertSec.run(
      null, 'مقالات وتقارير', 'قسم رئيسي', 'articles',
      'from-purple-700 via-slate-900 to-slate-950', 'newspaper',
      JSON.stringify([path.join(DEFAULT_LIBRARY_DIR, 'مقالات وتقارير')]), 1, 'both', 5
    );

    db.prepare(`
      INSERT INTO news_items (title, body, level, is_active)
      VALUES (?, ?, 'success', 1)
    `).run(
      'أهلاً بكم في الإصدار الجديد من استراحة الكامل',
      'تم ربط قسم «أفلام» بمسار مكتبة الأفلام العربية 2025 مع الفحص التلقائي الهرمي للمجلدات والمشغل السريع.'
    );
  });

  runSeed();
  logActivity(db, 'system', 'تهيئة أولية للمكتبة', `تم إنشاء الأقسام الافتراضية وربط قسم «أفلام» بالمسار ${DEFAULT_MOVIES_SCAN_PATH}`);
}

/**
 * Ensures the main «أفلام» section (H:\افلام) and its Arabic 2025 subsection
 * (H:\افلام\افلام عربي\2025 عربي) exist and are linked to their real Windows drive paths
 * without duplicating movies or adding any fake/mock entries.
 */
function ensurePrimaryMoviesSection() {
  if (!MOVIES_ROOT_PATH && !DEFAULT_MOVIES_SCAN_PATH) return;
  const rootPath = MOVIES_ROOT_PATH || DEFAULT_MOVIES_SCAN_PATH;
  const rootKey = canonicalPathKey(rootPath);
  const arabic2025Key = canonicalPathKey(DEFAULT_MOVIES_SCAN_PATH);

  let moviesMain = db.prepare(`
    SELECT * FROM sections
    WHERE parent_id IS NULL AND (name = 'أفلام' OR name = 'افلام')
    ORDER BY id ASC LIMIT 1
  `).get();

  if (!moviesMain) {
    const ins = db.prepare(`
      INSERT INTO sections (
        parent_id, name, subtitle, section_type, gradient, icon,
        scan_paths_json, auto_scan_enabled, content_mode, allow_downloads, is_hidden, sort_order
      ) VALUES (NULL, 'أفلام', 'مكتبة الأفلام', 'movies', 'from-sky-700 via-slate-900 to-slate-950', 'film', ?, 1, 'both', 1, 0, 0)
    `).run(JSON.stringify([rootPath]));
    moviesMain = db.prepare('SELECT * FROM sections WHERE id = ?').get(ins.lastInsertRowid);
    logActivity(db, 'system', 'ربط قسم أفلام تلقائياً', rootPath);
  } else {
    const currentPaths = parseScanPaths(moviesMain.scan_paths_json);
    const hasRoot = currentPaths.some((p) => canonicalPathKey(p) === rootKey);
    // If parent still directly points to the Arabic 2025 subpath, migrate it cleanly to MOVIES_ROOT_PATH
    const filteredPaths = currentPaths.filter((p) => canonicalPathKey(p) !== arabic2025Key || rootKey === arabic2025Key);
    if (!hasRoot || filteredPaths.length !== currentPaths.length) {
      const updatedPaths = hasRoot ? filteredPaths : [rootPath, ...filteredPaths];
      const nextContentMode = moviesMain.content_mode === 'manual' ? 'both' : (moviesMain.content_mode || 'both');
      db.prepare(`
        UPDATE sections SET
          name = 'أفلام',
          section_type = 'movies',
          scan_paths_json = ?,
          auto_scan_enabled = 1,
          content_mode = ?,
          is_hidden = 0,
          updated_at = datetime('now')
        WHERE id = ?
      `).run(JSON.stringify(updatedPaths), nextContentMode, moviesMain.id);
      logActivity(db, 'system', 'تحديث مسار قسم أفلام الرئيسي', rootPath);
    }
  }

  // Ensure dedicated «أفلام عربي 2025» subsection under «أفلام» pointing to H:\افلام\افلام عربي\2025 عربي
  if (DEFAULT_MOVIES_SCAN_PATH && arabic2025Key !== rootKey && moviesMain) {
    const childMatch = db.prepare(`
      SELECT * FROM sections
      WHERE parent_id = ? AND (name = 'أفلام عربي 2025' OR name = 'افلام عربي 2025' OR scan_paths_json LIKE ?)
      ORDER BY id ASC LIMIT 1
    `).get(moviesMain.id, `%${DEFAULT_MOVIES_SCAN_PATH}%`);

    if (!childMatch) {
      db.prepare(`
        INSERT INTO sections (
          parent_id, name, subtitle, section_type, gradient, icon,
          scan_paths_json, auto_scan_enabled, content_mode, allow_downloads, is_hidden, sort_order
        ) VALUES (?, 'أفلام عربي 2025', 'أفلام عربية', 'movies', 'from-cyan-700 via-slate-900 to-slate-950', 'film', ?, 1, 'both', 1, 0, 0)
      `).run(moviesMain.id, JSON.stringify([DEFAULT_MOVIES_SCAN_PATH]));
      logActivity(db, 'system', 'ربط قسم أفلام عربي 2025 تلقائياً', DEFAULT_MOVIES_SCAN_PATH);
    } else {
      const childPaths = parseScanPaths(childMatch.scan_paths_json);
      if (!childPaths.some((p) => canonicalPathKey(p) === arabic2025Key)) {
        db.prepare(`
          UPDATE sections SET
            section_type = 'movies',
            scan_paths_json = ?,
            auto_scan_enabled = 1,
            content_mode = CASE WHEN content_mode = 'manual' THEN 'both' ELSE content_mode END,
            updated_at = datetime('now')
          WHERE id = ?
        `).run(JSON.stringify([DEFAULT_MOVIES_SCAN_PATH, ...childPaths]), childMatch.id);
      }
    }
  }
}

// ============================================================================
// 5. Serialization, Counting & Breadcrumb Helpers
// ============================================================================
function getSectionPosterInfo(sec, opts = {}) {
  if (!sec) return { hasPoster: false, posterUrl: '' };
  const rev = mediaAssetRevision;
  const skipDiskProbe = Boolean(opts && opts.skipDiskPosterProbe);
  if (skipDiskProbe) {
    if (sec.poster_path) {
      const safe = path.basename(String(sec.poster_path).replace(/\\/g, '/'));
      if (cachedFileExists(path.join(activePostersDir, safe)) || cachedFileExists(path.join(POSTERS_DIR, safe))) {
        return { hasPoster: true, posterUrl: `/uploads/posters/${encodeURIComponent(safe)}?v=${rev}` };
      }
    }
    return { hasPoster: false, posterUrl: '' };
  }
  const cacheKey = `sec_poster:${sec.id}:${sec.poster_path || ''}:${sec.scan_paths_json || ''}:${activePostersDir}:${rev}`;
  return getCachedQuery(cacheKey, () => {
    if (sec.poster_path) {
      const safe = path.basename(String(sec.poster_path).replace(/\\/g, '/'));
      if (cachedFileExists(path.join(activePostersDir, safe)) || cachedFileExists(path.join(POSTERS_DIR, safe))) {
        return { hasPoster: true, posterUrl: `/uploads/posters/${encodeURIComponent(safe)}?v=${rev}` };
      }
    }
    const paths = parseScanPaths(sec.scan_paths_json);
    for (const p of paths) {
      const norm = normalizeDiskPath(p);
      if (norm && cachedFileExists(norm)) {
        try {
          const entries = fs.readdirSync(norm, { withFileTypes: true });
          const found = findFolderPosterFile(entries, norm);
          if (found) return { hasPoster: true, posterUrl: `/api/section-poster/${sec.id}?v=${rev}` };
        } catch (_e) { /* ignore */ }
      }
    }
    return { hasPoster: false, posterUrl: '' };
  }, 15000);
}

function getItemPosterInfo(item, parentItem = null, sectionRow = null, opts = {}) {
  const rev = mediaAssetRevision;
  const isLight = Boolean(opts && opts.light);
  if (item.custom_poster_path) {
    const safe = path.basename(String(item.custom_poster_path).replace(/\\/g, '/'));
    const hasCustom = isLight
      ? (listCentralPosterFilenamesSetCached().has(safe.toLowerCase()) || cachedFileExists(path.join(activePostersDir, safe)) || cachedFileExists(path.join(POSTERS_DIR, safe)))
      : (cachedFileExists(path.join(activePostersDir, safe)) || cachedFileExists(path.join(POSTERS_DIR, safe)));
    if (hasCustom) {
      return { hasPoster: true, posterUrl: `/uploads/posters/${encodeURIComponent(safe)}?v=${rev}`, source: 'custom' };
    }
  }
  if (item.item_type === 'image') {
    if (item.full_path && (isLight || cachedFileExists(item.full_path))) {
      const cacheBust = `${item.disk_mtime_ms || item.file_size || 1}_${rev}`;
      return { hasPoster: true, posterUrl: `/api/image/${item.id}?variant=mobile&v=${encodeURIComponent(cacheBust)}`, source: 'image' };
    }
    if (item.external_url) {
      return { hasPoster: true, posterUrl: item.external_url, source: 'external' };
    }
  }
  const activeDiskPoster = isLight
    ? (item.selected_poster_path || item.disk_poster_path || '')
    : ((item.selected_poster_path && cachedFileExists(item.selected_poster_path) ? item.selected_poster_path : '') ||
       (item.disk_poster_path && cachedFileExists(item.disk_poster_path) ? item.disk_poster_path : ''));
  if (activeDiskPoster) {
    const cacheBust = `${item.disk_mtime_ms || 1}_${path.basename(activeDiskPoster).length}_${rev}`;
    return { hasPoster: true, posterUrl: `/api/item-poster/${item.id}?v=${encodeURIComponent(cacheBust)}`, source: 'disk' };
  }
  if (item.item_type !== 'folder' && parentItem) {
    const p = getItemPosterInfo(parentItem, null, null, opts);
    if (p.hasPoster) return { ...p, source: 'inherited' };
  }
  if (item.item_type !== 'folder' && sectionRow) {
    const s = getSectionPosterInfo(sectionRow);
    if (s.hasPoster) return { ...s, source: 'inherited' };
  }
  return { hasPoster: false, posterUrl: '', source: 'default' };
}

function getAllSectionSubCountsMap() {
  return getCachedQuery('section_sub_counts_map', () => {
    const map = new Map();
    const ensure = (sid) => {
      const id = Number(sid);
      let entry = map.get(id);
      if (!entry) {
        entry = { subSectionsCount: 0, itemsCount: 0, latestActivityMs: 0 };
        map.set(id, entry);
      }
      return entry;
    };
    const subRows = db.prepare(`
      SELECT parent_id AS sid, COUNT(*) AS cnt
      FROM sections
      WHERE parent_id IS NOT NULL AND is_hidden = 0
      GROUP BY parent_id
    `).all();
    for (const r of subRows) {
      ensure(r.sid).subSectionsCount = Number(r.cnt || 0);
    }
    const itemRows = db.prepare(`
      SELECT section_id AS sid,
             SUM(CASE WHEN is_hidden = 0 THEN 1 ELSE 0 END) AS visible_cnt,
             MAX(latest_activity_ms) AS max_act
      FROM library_items
      GROUP BY section_id
    `).all();
    for (const r of itemRows) {
      const e = ensure(r.sid);
      e.itemsCount = Number(r.visible_cnt || 0);
      e.latestActivityMs = Number(r.max_act || 0);
    }
    return map;
  }, 15000);
}

function getSectionSubCounts(sectionId) {
  const countsMap = getAllSectionSubCountsMap();
  return countsMap.get(Number(sectionId)) || {
    subSectionsCount: 0,
    itemsCount: 0,
    latestActivityMs: 0
  };
}

function getSectionTypeLabel(t) {
  const map = {
    main: 'رئيسي',
    movies: 'أفلام',
    series: 'مسلسلات',
    apps: 'برامج وألعاب',
    audio: 'صوتيات وإسلاميات',
    articles: 'مقالات وتقارير',
    video: 'مرئيات',
    gallery: 'صور ومعارض',
    links: 'روابط ومراجع',
    files: 'ملفات ومستندات',
    mixed: 'منوعات'
  };
  return map[t] || 'قسم';
}

function serializeSectionCard(sec, includeAdminFields = false, adminUser = null, opts = {}) {
  const poster = getSectionPosterInfo(sec, opts);
  const counts = getSectionSubCounts(sec.id);
  const aggViews = getAggregatedViewsCache();
  const ownViews = Number(sec.views || 0);
  const totalViews = aggViews.sectionTotalViews.get(Number(sec.id)) ?? ownViews;
  const scanPaths = parseScanPaths(sec.scan_paths_json);
  const secDlPolicy = resolveEffectiveDownloadPolicy(db, sec);
  const secOwnAllowance = resolveSectionDownloadAllowance(db, sec);
  const base = {
    kind: 'section',
    id: sec.id,
    sectionId: sec.id,
    parentId: sec.parent_id,
    type: 'folder',
    sectionType: sec.section_type,
    sectionTypeLabel: getSectionTypeLabel(sec.section_type),
    badgeLabel: 'قسم',
    title: sec.name,
    altTitles: parseAltTitles(sec.alt_titles || ''),
    subtitle: sec.subtitle || (sec.parent_id ? getSectionTypeLabel(sec.section_type) : 'قسم رئيسي'),
    posterUrl: poster.posterUrl,
    hasPoster: poster.hasPoster,
    gradient: sec.gradient || 'from-sky-700 via-slate-900 to-slate-950',
    icon: sec.icon || 'folder',
    views: ownViews,
    totalViews,
    childCount: counts.subSectionsCount + counts.itemsCount,
    subSectionsCount: counts.subSectionsCount,
    itemsCount: counts.itemsCount,
    isNew: isTimestampNew(counts.latestActivityMs, sec.created_at),
    latestActivityMs: Math.max(counts.latestActivityMs, parseIsoMs(sec.created_at)),
    allowDownloads: Boolean(sec.allow_downloads),
    effectiveAllowDownloads: secDlPolicy.allowed,
    inheritedAllowDownloads: secOwnAllowance.allowed,
    downloadPolicyCode: secDlPolicy.code,
    downloadPolicyStatusLabel: secDlPolicy.statusLabelAr,
    isHidden: Boolean(sec.is_hidden),
    sortOrder: Number(sec.sort_order || 0)
  };

  if (includeAdminFields) {
    const effStream = resolveEffectiveSpeedLimit(sec, 'view', null);
    const effDownload = resolveEffectiveSpeedLimit(sec, 'download', null);
    const ownStreamKbps = Number(sec.view_speed_kbps || 0);
    const ownDownloadKbps = Number(sec.download_speed_kbps || 0);
    return {
      ...base,
      scanPaths,
      autoScanEnabled: Boolean(sec.auto_scan_enabled),
      contentMode: sec.content_mode || 'both',
      viewSpeedKbps: ownStreamKbps,
      streamSpeedKbps: ownStreamKbps,
      downloadSpeedKbps: ownDownloadKbps,
      effectiveStreamSpeedKbps: effStream.rateKbps,
      effectiveStreamSpeedSource: effStream.source,
      effectiveDownloadSpeedKbps: effDownload.rateKbps,
      effectiveDownloadSpeedSource: effDownload.source,
      allowedPublishers: parseSectionAcl(sec.allowed_publishers_json),
      allowedEditors: parseSectionAcl(sec.allowed_editors_json),
      canPublish: adminUser ? canUserPublishInSection(adminUser, sec) : true,
      canEdit: adminUser ? canUserEditInSection(adminUser, sec) : true,
      lastSyncAt: sec.last_sync_at || null
    };
  }
  return base;
}

function getItemBadgeLabel(itemType) {
  switch (itemType) {
    case 'folder': return 'مجلد';
    case 'movie': return 'فيلم';
    case 'video': return 'فيديو';
    case 'audio': return 'صوت';
    case 'image': return 'صورة';
    case 'article': return 'مقالة';
    case 'link': return 'رابط';
    case 'file': return 'ملف';
    default: return 'ملف';
  }
}

const BROWSER_NATIVE_VIDEO_EXTS = new Set(['.mp4', '.webm', '.m4v', '.ogg', '.ogv', '.mov']);

function inferVideoQualityLabel(fileName, ext, sizeFormatted) {
  const name = String(fileName || '');
  const parts = [];
  if (/(?:2160p|4k|uhd)/i.test(name)) parts.push('4K (2160p)');
  else if (/(?:1440p|2k)/i.test(name)) parts.push('2K (1440p)');
  else if (/(?:1080p|fhd|full[\s._-]?hd)/i.test(name)) parts.push('1080p HD');
  else if (/720p/i.test(name)) parts.push('720p HD');
  else if (/480p/i.test(name)) parts.push('480p SD');
  else if (/360p/i.test(name)) parts.push('360p');
  else if (/240p/i.test(name)) parts.push('240p');

  if (/bluray|bdrip|brrip/i.test(name)) parts.push('BluRay');
  else if (/web[\s._-]?(?:dl|rip)/i.test(name)) parts.push('WEB-DL');
  else if (/hdtv/i.test(name)) parts.push('HDTV');
  else if (/hdr/i.test(name)) parts.push('HDR');

  const cleanExt = String(ext || '').replace(/^\./, '').toUpperCase();
  if (parts.length > 0) {
    return `${parts.join(' • ')}${cleanExt ? ` (${cleanExt})` : ''}`;
  }
  return `${cleanExt || 'VIDEO'}${sizeFormatted ? ` • ${sizeFormatted}` : ''}`;
}

const SUBTITLE_EXTS_SET = new Set(['.srt', '.vtt', '.ass', '.ssa', '.sub']);

function discoverSiblingSubtitlesForVideo(item) {
  if (!item || item.item_type !== 'video' || !item.full_path) return [];
  const norm = normalizeDiskPath(item.full_path);
  if (!norm || !isDiskPathAuthorized(norm) || !cachedFileExists(norm)) return [];
  try {
    const dir = path.dirname(norm);
    if (!isDiskPathAuthorized(dir)) return [];
    const dirSubs = getCachedQuery(`dir_subtitles:${dir}`, () => {
      try {
        const entries = fs.readdirSync(dir, { withFileTypes: true });
        const list = [];
        for (const ent of entries) {
          if (!ent.isFile()) continue;
          const ext = path.extname(ent.name).toLowerCase();
          if (!SUBTITLE_EXTS_SET.has(ext)) continue;
          const full = path.join(dir, ent.name);
          if (!isDiskPathAuthorized(full)) continue;
          list.push({
            name: ent.name,
            displayName: cleanDisplayTitle(ent.name),
            path: full,
            ext,
            base: path.basename(ent.name, ext).toLowerCase()
          });
        }
        return list.sort((a, b) => naturalCompare(a.name, b.name));
      } catch (_e) {
        return [];
      }
    }, 15000);
    if (!dirSubs.length) return [];
    const videoBase = path.basename(norm, path.extname(norm)).toLowerCase();
    const matched = dirSubs.filter((s) => s.base === videoBase || s.base.startsWith(`${videoBase}.`) || s.base.startsWith(`${videoBase}_`));
    return matched.length > 0 ? matched : dirSubs;
  } catch (_e) {
    return [];
  }
}

function serializeMovieAssets(item, allowDownloads) {
  if (item.item_type === 'video') {
    const siblingSubs = discoverSiblingSubtitlesForVideo(item);
    const ext = (item.extension || path.extname(item.full_path || '')).toLowerCase();
    const sizeFormatted = formatFileSize(item.file_size);
    const fileName = item.full_path ? path.basename(item.full_path) : item.title;
    return {
      videos: item.full_path
        ? [{
            index: 0,
            name: fileName,
            displayName: item.title,
            path: item.full_path,
            ext,
            size: Number(item.file_size || 0),
            sizeFormatted,
            qualityLabel: inferVideoQualityLabel(fileName, ext, sizeFormatted),
            browserFriendly: BROWSER_NATIVE_VIDEO_EXTS.has(ext),
            mimeType: item.mime_type || getMimeType(item.full_path),
            isSelected: true,
            selected: true,
            streamUrl: `/stream/item/${item.id}`,
            downloadUrl: allowDownloads ? `/download/item/${item.id}` : null
          }]
        : [],
      subtitles: siblingSubs.map((s, idx) => ({
        index: idx,
        name: s.name,
        displayName: s.displayName || s.name,
        path: s.path,
        ext: s.ext,
        sizeFormatted: '',
        isSelected: idx === 0,
        selected: idx === 0,
        vttUrl: `/api/movie/${item.id}/subtitle/${idx}`,
        rawUrl: `/api/movie/${item.id}/subtitle/${idx}?raw=1`
      })),
      images: [],
      selectedVideoIndex: 0,
      selectedSubtitleIndex: siblingSubs.length > 0 ? 0 : -1,
      selectedPosterIndex: -1,
      hasMultipleVideos: false,
      hasSubtitles: siblingSubs.length > 0,
      hasMultipleSubtitles: siblingSubs.length > 1,
      hasMultipleImages: false
    };
  }
  if (item.item_type !== 'movie') return null;
  const parsed = parseMovieAssetsJson(item.media_assets_json);
  const selVideoKey = canonicalPathKey(item.selected_video_path || '');
  const selSubKey = canonicalPathKey(item.selected_subtitle_path || '');
  const selPosterKey = canonicalPathKey(item.selected_poster_path || item.disk_poster_path || '');

  let selectedVideoIndex = parsed.videos.findIndex((v) => canonicalPathKey(v.path) === selVideoKey);
  if (selectedVideoIndex < 0 && parsed.videos.length > 0) selectedVideoIndex = 0;

  let selectedSubtitleIndex = selSubKey
    ? parsed.subtitles.findIndex((s) => canonicalPathKey(s.path) === selSubKey)
    : -1;

  let selectedPosterIndex = selPosterKey
    ? parsed.images.findIndex((img) => canonicalPathKey(img.path) === selPosterKey)
    : -1;
  if (selectedPosterIndex < 0 && parsed.images.length > 0) selectedPosterIndex = 0;

  return {
    videos: parsed.videos.map((v, idx) => {
      const ext = (v.ext || path.extname(v.name || '')).toLowerCase();
      const sizeFormatted = v.sizeFormatted || formatFileSize(v.size);
      const compat = inspectVideoCompatibility(v.path || v.name || '');
      return {
        index: idx,
        name: v.name,
        displayName: v.displayName || v.name,
        path: v.path,
        ext,
        size: Number(v.size || 0),
        sizeFormatted,
        qualityLabel: inferVideoQualityLabel(v.name, ext, sizeFormatted),
        browserFriendly: Boolean(BROWSER_NATIVE_VIDEO_EXTS.has(ext) && compat.browserCompatible),
        browserCompatible: compat.browserCompatible,
        videoCodec: compat.videoCodec,
        compatibilityNote: compat.compatibilityNote,
        mimeType: getMimeType(v.path || v.name || '') || v.mimeType,
        isSelected: idx === selectedVideoIndex,
        selected: idx === selectedVideoIndex,
        streamUrl: `/api/movie/${item.id}/video/${idx}`,
        downloadUrl: allowDownloads ? `/api/movie/${item.id}/video/${idx}?download=1` : null
      };
    }),
    subtitles: parsed.subtitles.map((s, idx) => ({
      index: idx,
      name: s.name,
      displayName: s.displayName || s.name,
      path: s.path,
      ext: s.ext || path.extname(s.name || '').toLowerCase(),
      sizeFormatted: s.sizeFormatted || formatFileSize(s.size),
      isSelected: idx === selectedSubtitleIndex,
      selected: idx === selectedSubtitleIndex,
      vttUrl: `/api/movie/${item.id}/subtitle/${idx}`,
      rawUrl: `/api/movie/${item.id}/subtitle/${idx}?raw=1`
    })),
    images: parsed.images.map((img, idx) => ({
      index: idx,
      name: img.name,
      displayName: img.displayName || img.name,
      path: img.path,
      ext: img.ext || path.extname(img.name || '').toLowerCase(),
      sizeFormatted: img.sizeFormatted || formatFileSize(img.size),
      isSelected: idx === selectedPosterIndex,
      selected: idx === selectedPosterIndex,
      imageUrl: `/api/movie/${item.id}/image/${idx}`,
      url: `/api/movie/${item.id}/image/${idx}`
    })),
    selectedVideoIndex,
    selectedSubtitleIndex,
    selectedPosterIndex,
    hasMultipleVideos: parsed.videos.length > 1,
    hasSubtitles: parsed.subtitles.length > 0,
    hasMultipleSubtitles: parsed.subtitles.length > 1,
    hasMultipleImages: parsed.images.length > 1
  };
}

function serializeItemCard(item, sectionRow = null, parentItem = null, extra = {}) {
  const isLight = Boolean(extra && extra.light);
  const poster = getItemPosterInfo(item, parentItem, sectionRow, { light: isLight });
  const displayTitle = String(item.custom_title || '').trim() || item.title;
  const dlPolicy = resolveEffectiveDownloadPolicy(db, sectionRow);
  const allowDownloads = dlPolicy.allowed;
  const hasDiskFile = Boolean(item.full_path && item.item_type !== 'folder');
  const hasExternalUrl = Boolean(item.external_url);
  let movieAssets = null;
  let lightVideoCount = 0;
  let lightSubtitleCount = 0;
  let effectiveFilePath = item.full_path || '';
  let effectiveFileSize = Number(item.file_size || 0);
  let activeMovieDownloadUrl = null;

  if (!isLight) {
    movieAssets = serializeMovieAssets(item, allowDownloads);
    if (movieAssets && movieAssets.videos.length > 0) {
      const activeVid = movieAssets.videos[movieAssets.selectedVideoIndex] || movieAssets.videos[0];
      if (activeVid) {
        if (!effectiveFileSize && activeVid.size) effectiveFileSize = Number(activeVid.size || 0);
        // For movie folders, item.full_path is the directory (no extension) — always resolve to the actual video file!
        if (activeVid.path) effectiveFilePath = activeVid.path;
        else if (item.selected_video_path) effectiveFilePath = item.selected_video_path;
        if (activeVid.downloadUrl) activeMovieDownloadUrl = activeVid.downloadUrl;
      }
    } else if (item.selected_video_path) {
      effectiveFilePath = item.selected_video_path;
    }
  } else if (item.item_type === 'movie' && item.media_assets_json) {
    const parsed = parseMovieAssetsJson(item.media_assets_json);
    lightVideoCount = parsed.videos.length;
    lightSubtitleCount = parsed.subtitles.length;
    if (parsed.videos.length > 0) {
      if (!effectiveFileSize) effectiveFileSize = Number(parsed.videos[0].size || 0);
      if (item.selected_video_path) effectiveFilePath = item.selected_video_path;
      else if (parsed.videos[0].path) effectiveFilePath = parsed.videos[0].path;
    } else if (item.selected_video_path) {
      effectiveFilePath = item.selected_video_path;
    }
  } else if (item.selected_video_path && (!path.extname(effectiveFilePath))) {
    effectiveFilePath = item.selected_video_path;
  }

  const isPlayable = item.item_type === 'movie' || item.item_type === 'video' || item.item_type === 'audio';
  const releaseYear = item.release_year !== undefined && item.release_year !== null && Number.isFinite(Number(item.release_year))
    ? Number(item.release_year)
    : extractReleaseYear(displayTitle, item.title, item.raw_name, item.relative_path);
  const category = String(item.category || '').trim() || extractItemCategory({
    title: displayTitle,
    subtitle: item.subtitle || '',
    description: item.description || '',
    relativePath: item.relative_path || '',
    sectionName: sectionRow ? sectionRow.name : '',
    sectionType: sectionRow ? sectionRow.section_type : '',
    itemType: item.item_type || ''
  });
  const isFavorite = typeof extra?.isFavorite === 'boolean'
    ? extra.isFavorite
    : (extra?.favoriteIds instanceof Set ? extra.favoriteIds.has(Number(item.id)) : false);

  const allowedExtSetting = getAllowedDownloadExtensionsSetting();
  const extCheckTarget = effectiveFilePath || (item.extension ? `file${item.extension}` : '');
  const hasDownloadSource = hasExternalUrl || hasDiskFile || Boolean(movieAssets && movieAssets.videos && movieAssets.videos.length > 0);
  const dlPerm = (hasDiskFile || Boolean(effectiveFilePath)) && extCheckTarget
    ? evaluateDownloadPermission(extCheckTarget, allowedExtSetting)
    : { allowed: Boolean(hasExternalUrl), ext: item.extension || '', reason: '' };
  const downloadAllowed = Boolean(
    item.item_type !== 'folder' &&
    allowDownloads &&
    hasDownloadSource &&
    (hasExternalUrl || dlPerm.allowed)
  );
  const downloadBlockedCode = !allowDownloads
    ? dlPolicy.code
    : (hasDownloadSource && !hasExternalUrl && !dlPerm.allowed ? 'FILE_TYPE_NOT_ALLOWED' : '');
  const downloadBlockedReason = !allowDownloads
    ? dlPolicy.reason
    : (hasDownloadSource && !hasExternalUrl && !dlPerm.allowed ? dlPerm.reason : '');
  const downloadBadgeText = !allowDownloads
    ? dlPolicy.badgeText
    : (hasDownloadSource && !hasExternalUrl && !dlPerm.allowed ? dlPerm.reason : '');
  const downloadPausedUntil = !allowDownloads ? dlPolicy.pausedUntil : null;
  const previewInfo = getFilePreviewInfo(effectiveFilePath || item.extension || '', item.item_type);
  const isVideoLike = previewInfo.previewType === 'video' || item.item_type === 'movie' || item.item_type === 'video';
  const videoCompat = isVideoLike
    ? inspectVideoCompatibility(effectiveFilePath || (item.extension ? `file${item.extension}` : ''), { skipDiskRead: isLight })
    : { ext: previewInfo.ext || '', mimeType: getMimeType(effectiveFilePath || item.extension || ''), videoCodec: '', browserCompatible: true, compatibilityNote: '', reasonCode: 'ok' };
  const imageBust = encodeURIComponent(`${item.disk_mtime_ms || effectiveFileSize || 1}`);

  return {
    kind: 'item',
    subtitleCount: lightSubtitleCount,
    videoCount: lightVideoCount,
    id: item.id,
    itemId: item.id,
    sectionId: item.section_id,
    parentItemId: item.parent_item_id,
    sourceType: item.source_type,
    type: item.item_type,
    badgeLabel: getItemBadgeLabel(item.item_type),
    title: displayTitle,
    customTitle: item.custom_title || '',
    altTitles: parseAltTitles(item.alt_titles || ''),
    rawTitle: item.title,
    subtitle:
      item.item_type === 'folder' && Number(item.child_count || 0) > 0
        ? `${sectionRow ? sectionRow.name : 'مجلد'} • ${item.child_count} عنصر`
        : (item.subtitle || (sectionRow ? sectionRow.name : '')),
    description: item.description || '',
    category,
    releaseYear,
    isFavorite,
    resumeProgress: extra?.resumeProgress || null,
    watchedAt: extra?.watchedAt || null,
    hasArticleBody: Boolean(item.article_body),
    posterUrl: poster.posterUrl,
    hasPoster: poster.hasPoster,
    posterSource: poster.source,
    gradient: item.gradient || (sectionRow ? sectionRow.gradient : 'from-slate-700 via-slate-900 to-slate-950'),
    icon: item.icon || (item.item_type === 'folder' ? 'folder' : (item.item_type === 'movie' ? 'film' : item.item_type)),
    views: Number(item.views || 0),
    childCount: Number(item.child_count || 0),
    fileSize: effectiveFileSize,
    fileSizeFormatted: formatFileSize(effectiveFileSize),
    extension: item.extension || previewInfo.ext || '',
    mimeType: videoCompat.mimeType || getMimeType(effectiveFilePath || item.extension || ''),
    videoCodec: videoCompat.videoCodec || '',
    browserCompatible: videoCompat.browserCompatible !== false,
    compatibilityNote: videoCompat.compatibilityNote || '',
    compatibilityReason: videoCompat.reasonCode || 'ok',
    winPath: item.full_path || item.external_url || '',
    externalUrl: item.external_url || '',
    selectedVideoPath: item.selected_video_path || '',
    selectedSubtitlePath: item.selected_subtitle_path || '',
    selectedPosterPath: item.selected_poster_path || item.disk_poster_path || '',
    movieAssets,
    isNew: isTimestampNew(item.latest_activity_ms || item.disk_mtime_ms, item.first_seen_at),
    isFeatured: Boolean(item.is_featured),
    featuredOrder: Number(item.featured_order || 0),
    isExclusive: Boolean(item.is_exclusive),
    isHidden: Boolean(item.is_hidden),
    createdByUserId: item.created_by_user_id ? Number(item.created_by_user_id) : null,
    sectionName: sectionRow ? sectionRow.name : '',
    allowDownloads,
    downloadAllowed,
    downloadBlockedCode,
    downloadBlockedReason,
    downloadBadgeText,
    downloadPausedUntil,
    streamSpeedKbps: Number(item.stream_speed_kbps || 0),
    downloadSpeedKbps: Number(item.download_speed_kbps || 0),
    effectiveStreamSpeedKbps: resolveEffectiveSpeedLimit(sectionRow, 'view', item).rateKbps,
    effectiveDownloadSpeedKbps: resolveEffectiveSpeedLimit(sectionRow, 'download', item).rateKbps,
    supportsResume: hasDiskFile,
    previewType: previewInfo.previewType,
    previewUrl: hasDiskFile ? `/api/file/${item.id}/preview` : null,
    fileInfoUrl: hasDiskFile ? `/api/file/${item.id}/info` : null,
    mobileImageUrl: item.item_type === 'image' && hasDiskFile ? `/api/image/${item.id}?variant=mobile&v=${imageBust}` : null,
    fullImageUrl: item.item_type === 'image' && hasDiskFile ? `/api/image/${item.id}?variant=full&v=${imageBust}` : null,
    latestActivityMs: Number(item.latest_activity_ms || item.disk_mtime_ms || parseIsoMs(item.first_seen_at)),
    streamUrl: isPlayable
      ? (hasExternalUrl ? item.external_url : `/stream/item/${item.id}`)
      : null,
    mediaUrl:
      item.item_type === 'image' || item.item_type === 'download' || item.item_type === 'file'
        ? (hasDiskFile ? `/media/item/${item.id}` : (hasExternalUrl ? item.external_url : null))
        : null,
    downloadUrl:
      item.item_type !== 'folder' && downloadAllowed
        ? (activeMovieDownloadUrl || (hasExternalUrl ? item.external_url : (hasDiskFile ? `/download/item/${item.id}` : null)))
        : null,
    articleUrl: item.item_type === 'article' ? `/api/library/article/${item.id}` : null
  };
}

/**
 * Slims browse/home list cards so mobile clients receive only the fields needed
 * for rendering cards (stripping heavy movieAssets arrays, raw disk paths, and verbose metadata).
 * Full item details are loaded on demand via GET /api/library/item/:id.
 */
function compactCardForBrowse(card) {
  if (!card || typeof card !== 'object') return card;
  if (card.kind === 'section') {
    const out = {
      kind: 'section',
      id: card.id,
      sectionId: card.sectionId,
      parentId: card.parentId ?? null,
      type: 'folder',
      sectionType: card.sectionType,
      sectionTypeLabel: card.sectionTypeLabel,
      badgeLabel: card.badgeLabel,
      title: card.title,
      subtitle: card.subtitle || '',
      posterUrl: card.posterUrl || null,
      hasPoster: Boolean(card.hasPoster),
      gradient: card.gradient,
      icon: card.icon,
      views: Number(card.views || 0),
      totalViews: Number(card.totalViews ?? card.views ?? 0),
      childCount: Number(card.childCount || 0),
      subSectionsCount: Number(card.subSectionsCount || 0),
      itemsCount: Number(card.itemsCount || 0),
      isNew: Boolean(card.isNew),
      latestActivityMs: Number(card.latestActivityMs || 0),
      allowDownloads: Boolean(card.allowDownloads)
    };
    if (Array.isArray(card.collagePosters) && card.collagePosters.length) {
      out.collagePosters = card.collagePosters.slice(0, 6);
    }
    if (card.mostViewedEntity) out.mostViewedEntity = card.mostViewedEntity;
    return out;
  }

  const desc = String(card.description || '').trim();
  const ma = card.movieAssets;
  const subtitleCount = ma && Array.isArray(ma.subtitles) ? ma.subtitles.length : Number(card.subtitleCount || 0);
  const videoCount = ma && Array.isArray(ma.videos) ? ma.videos.length : Number(card.videoCount || 0);
  const out = {
    kind: 'item',
    id: card.id,
    itemId: card.itemId || card.id,
    sectionId: card.sectionId,
    parentItemId: card.parentItemId ?? null,
    type: card.type,
    badgeLabel: card.badgeLabel,
    title: card.title,
    subtitle: card.subtitle || '',
    description: desc.length > 140 ? `${desc.slice(0, 137)}…` : desc,
    category: card.category || '',
    releaseYear: card.releaseYear ?? null,
    isFavorite: Boolean(card.isFavorite),
    posterUrl: card.posterUrl || null,
    hasPoster: Boolean(card.hasPoster),
    gradient: card.gradient,
    icon: card.icon,
    views: Number(card.views || 0),
    childCount: Number(card.childCount || 0),
    fileSize: Number(card.fileSize || 0),
    fileSizeFormatted: card.fileSizeFormatted || '',
    extension: card.extension || '',
    isNew: Boolean(card.isNew),
    isFeatured: Boolean(card.isFeatured),
    isExclusive: Boolean(card.isExclusive),
    sectionName: card.sectionName || '',
    allowDownloads: Boolean(card.allowDownloads),
    downloadAllowed: Boolean(card.downloadAllowed),
    latestActivityMs: Number(card.latestActivityMs || 0)
  };
  if (card.totalViews !== undefined) out.totalViews = Number(card.totalViews || 0);
  if (card.mostViewedEntity) out.mostViewedEntity = card.mostViewedEntity;
  if (card.updatedAt) out.updatedAt = card.updatedAt;
  if (card.lastEpisodeAddedAt) out.lastEpisodeAddedAt = card.lastEpisodeAddedAt;
  if (card.addedAt) out.addedAt = card.addedAt;
  if (card.episodesCount !== undefined) out.episodesCount = Number(card.episodesCount || 0);
  if (card.isRecentlyUpdated) out.isRecentlyUpdated = true;
  if (card.exclusiveReason) out.exclusiveReason = card.exclusiveReason;
  if (subtitleCount > 0) out.subtitleCount = subtitleCount;
  if (videoCount > 0) out.videoCount = videoCount;
  if (card.resumeProgress) out.resumeProgress = card.resumeProgress;
  if (card.watchedAt) out.watchedAt = card.watchedAt;
  if (card.favoritedAt) out.favoritedAt = card.favoritedAt;
  if (card.externalUrl) out.externalUrl = card.externalUrl;
  if (card.streamUrl) out.streamUrl = card.streamUrl;
  if (card.mediaUrl) out.mediaUrl = card.mediaUrl;
  if (card.downloadUrl) out.downloadUrl = card.downloadUrl;
  if (card.downloadBlockedCode) out.downloadBlockedCode = card.downloadBlockedCode;
  if (card.downloadBlockedReason) out.downloadBlockedReason = card.downloadBlockedReason;
  if (card.downloadBadgeText) out.downloadBadgeText = card.downloadBadgeText;
  if (card.downloadPausedUntil) out.downloadPausedUntil = card.downloadPausedUntil;
  if (card.articleUrl) out.articleUrl = card.articleUrl;
  if (card.mobileImageUrl) out.mobileImageUrl = card.mobileImageUrl;
  if (card.fullImageUrl) out.fullImageUrl = card.fullImageUrl;
  if (card.previewType) out.previewType = card.previewType;
  if (card.previewUrl) out.previewUrl = card.previewUrl;
  if (card.fileInfoUrl) out.fileInfoUrl = card.fileInfoUrl;
  if (card.mimeType) out.mimeType = card.mimeType;
  if (card.browserCompatible === false) {
    out.browserCompatible = false;
    if (card.videoCodec) out.videoCodec = card.videoCodec;
    if (card.compatibilityNote) out.compatibilityNote = card.compatibilityNote;
    if (card.compatibilityReason) out.compatibilityReason = card.compatibilityReason;
  } else if (card.videoCodec) {
    out.browserCompatible = true;
    out.videoCodec = card.videoCodec;
  }
  return out;
}

function compactBrowseList(list) {
  return Array.isArray(list) ? list.map(compactCardForBrowse) : [];
}

function buildSectionBreadcrumbs(sectionId) {
  const crumbs = [{ kind: 'root', id: null, title: 'المكتبة' }];
  if (!sectionId) return crumbs;
  const chain = [];
  let cursor = db.prepare('SELECT * FROM sections WHERE id = ?').get(sectionId);
  let guard = 0;
  while (cursor && guard < 20) {
    chain.push(cursor);
    cursor = cursor.parent_id ? db.prepare('SELECT * FROM sections WHERE id = ?').get(cursor.parent_id) : null;
    guard++;
  }
  chain.reverse();
  for (const s of chain) {
    crumbs.push({ kind: 'section', id: s.id, title: s.name });
  }
  return crumbs;
}

function buildItemBreadcrumbs(itemRow) {
  const crumbs = buildSectionBreadcrumbs(itemRow.section_id);
  const chain = [];
  let cursor = itemRow;
  let guard = 0;
  while (cursor && guard < 25) {
    chain.push(cursor);
    cursor = cursor.parent_item_id ? db.prepare('SELECT * FROM library_items WHERE id = ?').get(cursor.parent_item_id) : null;
    guard++;
  }
  chain.reverse();
  for (const it of chain) {
    crumbs.push({
      kind: 'item',
      id: it.id,
      sectionId: it.section_id,
      title: String(it.custom_title || '').trim() || it.title
    });
  }
  return crumbs;
}

function sortCards(cards, sortMode) {
  const list = [...cards];
  if (sortMode === 'relevance') {
    list.sort((a, b) => {
      const sDiff = Number(b._score || 0) - Number(a._score || 0);
      if (sDiff !== 0) return sDiff;
      const vDiff = Number(b.views || 0) - Number(a.views || 0);
      if (vDiff !== 0) return vDiff;
      return Number(b.latestActivityMs || 0) - Number(a.latestActivityMs || 0);
    });
    return list;
  }
  if (sortMode === 'name' || sortMode === 'title') {
    list.sort((a, b) => naturalCompare(a.title, b.title) || (a.id - b.id));
    return list;
  }
  if (sortMode === 'name_desc') {
    list.sort((a, b) => naturalCompare(b.title, a.title) || (b.id - a.id));
    return list;
  }
  if (sortMode === 'date' || sortMode === 'newest') {
    list.sort((a, b) => {
      const tDiff = Number(b.latestActivityMs || 0) - Number(a.latestActivityMs || 0);
      if (tDiff !== 0) return tDiff;
      const yDiff = Number(b.releaseYear || 0) - Number(a.releaseYear || 0);
      if (yDiff !== 0) return yDiff;
      return Number(b.id || 0) - Number(a.id || 0);
    });
    return list;
  }
  if (sortMode === 'oldest') {
    list.sort((a, b) => {
      const tDiff = Number(a.latestActivityMs || 0) - Number(b.latestActivityMs || 0);
      if (tDiff !== 0) return tDiff;
      return Number(a.id || 0) - Number(b.id || 0);
    });
    return list;
  }
  if (sortMode === 'year') {
    list.sort((a, b) => {
      const yDiff = Number(b.releaseYear || 0) - Number(a.releaseYear || 0);
      if (yDiff !== 0) return yDiff;
      return Number(b.latestActivityMs || 0) - Number(a.latestActivityMs || 0);
    });
    return list;
  }
  if (sortMode === 'views' || sortMode === 'popular') {
    list.sort((a, b) => {
      const vDiff = Number(b.views || 0) - Number(a.views || 0);
      if (vDiff !== 0) return vDiff;
      return Number(b.latestActivityMs || 0) - Number(a.latestActivityMs || 0);
    });
    return list;
  }
  // Default: sections in configured sortOrder first, then folders naturally, then files naturally
  list.sort((a, b) => {
    const rank = (x) => (x.kind === 'section' ? 0 : x.type === 'folder' ? 1 : 2);
    const rDiff = rank(a) - rank(b);
    if (rDiff !== 0) return rDiff;
    if (a.kind === 'section' && b.kind === 'section') {
      return Number(a.sortOrder || 0) - Number(b.sortOrder || 0) || a.id - b.id;
    }
    return naturalCompare(a.title, b.title);
  });
  return list;
}

// ============================================================================
// 5B. Phase 9: Fast Arabic Search Engine, Facets, Favorites, Recent & Most Viewed
// ============================================================================
const searchQueryCache = new Map();
const SEARCH_CACHE_MAX = 160;
const SEARCH_CACHE_TTL_MS = 15000;
let searchCacheVersion = 1;
let smartSearchSnapshot = null;
const SMART_SNAPSHOT_TTL_MS = 45000;

function invalidateSearchCache() {
  searchCacheVersion += 1;
  smartSearchSnapshot = null;
  if (searchQueryCache.size > 0) searchQueryCache.clear();
}

function getSmartSearchSnapshot() {
  const now = Date.now();
  if (
    smartSearchSnapshot &&
    smartSearchSnapshot.version === searchCacheVersion &&
    (now - smartSearchSnapshot.ts) < SMART_SNAPSHOT_TTL_MS
  ) {
    return smartSearchSnapshot;
  }

  const secRows = db.prepare('SELECT * FROM sections WHERE is_hidden = 0 ORDER BY sort_order ASC, id ASC').all();
  const secById = new Map();
  const sectionDocs = [];
  for (const s of secRows) {
    secById.set(Number(s.id), s);
    sectionDocs.push({
      id: Number(s.id),
      row: s,
      profile: buildSmartDocProfile({
        title: s.name || '',
        altTitles: s.alt_titles || '',
        subtitle: s.subtitle || '',
        sectionName: s.name || ''
      })
    });
  }

  const itemRows = db.prepare('SELECT * FROM library_items WHERE is_hidden = 0').all();
  const itemDocs = [];
  for (const it of itemRows) {
    const sRow = secById.get(Number(it.section_id)) || null;
    const displayTitle = String(it.custom_title || '').trim() || String(it.title || '').trim();
    itemDocs.push({
      id: Number(it.id),
      sectionId: Number(it.section_id),
      itemType: String(it.item_type || ''),
      releaseYear: it.release_year !== undefined && it.release_year !== null ? Number(it.release_year) : null,
      categoryNorm: normalizeArabicSearchText(it.category || (sRow ? sRow.name : '')),
      row: it,
      profile: buildSmartDocProfile({
        title: displayTitle,
        rawName: it.raw_name || it.title || '',
        altTitles: it.alt_titles || '',
        subtitle: it.subtitle || '',
        sectionName: sRow ? sRow.name : '',
        category: it.category || '',
        relativePath: it.relative_path || '',
        description: it.description || '',
        releaseYear: it.release_year
      })
    });
  }

  smartSearchSnapshot = {
    version: searchCacheVersion,
    ts: now,
    sectionDocs,
    itemDocs
  };
  return smartSearchSnapshot;
}

function getSearchCacheEntry(key) {
  const entry = searchQueryCache.get(key);
  if (!entry) return null;
  if (entry.version !== searchCacheVersion || Date.now() - entry.ts > SEARCH_CACHE_TTL_MS) {
    searchQueryCache.delete(key);
    return null;
  }
  return entry.value;
}

function setSearchCacheEntry(key, value) {
  if (searchQueryCache.size >= SEARCH_CACHE_MAX) {
    const firstKey = searchQueryCache.keys().next().value;
    if (firstKey !== undefined) searchQueryCache.delete(firstKey);
  }
  searchQueryCache.set(key, { version: searchCacheVersion, ts: Date.now(), value });
}

function getAllowedSectionScope(authUser, requestedSectionId = null) {
  const allVisible = db.prepare('SELECT * FROM sections WHERE is_hidden = 0 ORDER BY sort_order ASC, id ASC').all();
  const visibleMap = new Map();
  for (const s of allVisible) {
    if (!isSectionEffectivelyHidden(s) && isSectionAllowedForUser(authUser, s)) {
      visibleMap.set(Number(s.id), s);
    }
  }
  if (requestedSectionId !== null && requestedSectionId !== undefined && requestedSectionId !== '') {
    const scopeId = Number.parseInt(requestedSectionId, 10);
    if (!Number.isInteger(scopeId) || scopeId <= 0) {
      return { errorStatus: 400, errorCode: 'INVALID_SECTION', errorMessage: 'معرّف القسم غير صالح.' };
    }
    const rawSec = db.prepare('SELECT * FROM sections WHERE id = ?').get(scopeId);
    if (!rawSec || isSectionEffectivelyHidden(rawSec)) {
      return { errorStatus: 404, errorCode: 'SECTION_NOT_FOUND', errorMessage: 'القسم غير موجود أو مخفي.' };
    }
    if (!isSectionAllowedForUser(authUser, rawSec)) {
      return { errorStatus: 403, errorCode: 'FORBIDDEN_SECTION', errorMessage: 'ليست لديك صلاحية الوصول إلى هذا القسم.' };
    }
    const subtreeIds = collectVisibleSectionSubtreeIds(scopeId)
      .filter((sid) => visibleMap.has(Number(sid)));
    return {
      scopeSection: rawSec,
      allowedIds: subtreeIds,
      sectionMap: visibleMap
    };
  }
  return {
    scopeSection: null,
    allowedIds: Array.from(visibleMap.keys()),
    sectionMap: visibleMap
  };
}

function getSearchFacets(authUser, requestedSectionId = null) {
  const scope = getAllowedSectionScope(authUser, requestedSectionId);
  if (scope.errorStatus) return scope;
  const { allowedIds, sectionMap } = scope;
  const sections = allowedIds
    .map((sid) => sectionMap.get(sid))
    .filter(Boolean)
    .map((s) => ({ id: s.id, name: s.name, parentId: s.parent_id || null, sectionType: s.section_type || 'general' }));

  if (allowedIds.length === 0) {
    return { sections: [], categories: [], years: [], itemTypes: [] };
  }

  const ph = allowedIds.map(() => '?').join(', ');
  const catRows = db.prepare(`
    SELECT category, COUNT(*) AS cnt
    FROM library_items
    WHERE is_hidden = 0 AND item_type != 'folder' AND section_id IN (${ph}) AND category != ''
    GROUP BY category
    ORDER BY cnt DESC, category ASC
    LIMIT 60
  `).all(...allowedIds);

  const yearRows = db.prepare(`
    SELECT release_year AS year, COUNT(*) AS cnt
    FROM library_items
    WHERE is_hidden = 0 AND item_type != 'folder' AND section_id IN (${ph}) AND release_year IS NOT NULL
    GROUP BY release_year
    ORDER BY release_year DESC
    LIMIT 50
  `).all(...allowedIds);

  return {
    sections,
    categories: catRows.map((r) => ({ name: r.category, count: Number(r.cnt || 0) })),
    years: yearRows.map((r) => ({ year: Number(r.year), count: Number(r.cnt || 0) }))
  };
}

function executeLibrarySearch({
  authUser = null,
  ownerKey = '',
  q = '',
  sectionId = null,
  category = '',
  year = null,
  itemType = '',
  sort = 'relevance',
  page = 1,
  limit = 60,
  includeSections = true,
  favoriteIds = null
} = {}) {
  const startedAt = Date.now();
  const scope = getAllowedSectionScope(authUser, sectionId);
  if (scope.errorStatus) return scope;

  const { scopeSection, allowedIds, sectionMap } = scope;
  const rawQuery = String(q || '').trim().slice(0, 140);
  const normQuery = normalizeArabicSearchText(rawQuery);
  const queryTokens = tokenizeNormalizedText(normQuery);
  const rawCategory = String(category || '').trim().slice(0, 60);
  const normCategory = normalizeArabicSearchText(rawCategory);
  const parsedYear = year !== null && year !== undefined && String(year).trim() !== ''
    ? Number.parseInt(year, 10)
    : null;
  const safeYear = Number.isInteger(parsedYear) && parsedYear >= 1920 && parsedYear <= 2040 ? parsedYear : null;
  const safeType = ['movie', 'video', 'audio', 'article', 'download', 'image', 'link', 'folder'].includes(String(itemType || '').toLowerCase())
    ? String(itemType).toLowerCase()
    : '';
  const validSorts = ['relevance', 'default', 'name', 'title', 'name_desc', 'date', 'newest', 'oldest', 'views', 'popular', 'year'];
  const effectiveSort = validSorts.includes(sort)
    ? (sort === 'default' && normQuery ? 'relevance' : sort)
    : (normQuery ? 'relevance' : 'date');
  const safeLimit = Math.max(1, Math.min(200, Number.parseInt(limit, 10) || 60));
  const safePage = Math.max(1, Number.parseInt(page, 10) || 1);

  const favSet = favoriteIds instanceof Set
    ? favoriteIds
    : (ownerKey ? getFavoriteItemIds(db, ownerKey) : new Set());

  const userScopeSig = authUser
    ? `u${authUser.id}:${(authUser.allowedSectionIds || []).join(',')}`
    : 'guest';
  const cacheKey = [
    userScopeSig, rawQuery, sectionId || '', normCategory, safeYear || '', safeType,
    effectiveSort, safePage, safeLimit, includeSections ? '1' : '0'
  ].join('|');

  const cached = getSearchCacheEntry(cacheKey);
  if (cached) {
    // Re-apply live per-user favorite flags on cached rows so toggle is always instantaneous
    const hydrated = cached.items.map((card) => (
      card.kind === 'item'
        ? { ...card, isFavorite: favSet.has(Number(card.id)) }
        : card
    ));
    return {
      ...cached,
      items: hydrated,
      elapsedMs: Date.now() - startedAt,
      fromCache: true
    };
  }

  if (allowedIds.length === 0) {
    const emptyRes = {
      mode: 'search',
      searchScope: scopeSection ? 'section' : 'global',
      section: scopeSection ? serializeSectionCard(scopeSection, false) : null,
      query: rawQuery,
      normalizedQuery: normQuery,
      filters: { sectionId: scopeSection ? scopeSection.id : null, category: rawCategory, year: safeYear, type: safeType },
      sort: effectiveSort,
      elapsedMs: Date.now() - startedAt,
      pagination: { page: safePage, limit: safeLimit, total: 0, totalPages: 1, hasMore: false },
      counts: { total: 0, items: 0, sections: 0, folders: 0 },
      items: []
    };
    return emptyRes;
  }

  const secPlaceholders = allowedIds.map(() => '?').join(', ');
  const allowedIdSet = new Set(allowedIds.map((id) => Number(id)));
  const matchedSectionCards = [];
  const queryProfile = normQuery ? buildSmartQueryProfile(rawQuery) : null;
  let isFuzzyFallback = false;
  let matchQuality = normQuery ? 'exact' : 'filter';
  let fuzzyNotice = '';
  let suggestedTitle = '';

  const seenPaths = new Set();
  const itemCards = [];

  if (normQuery && queryProfile) {
    // Smart Search Path (Arabic normalization + compact space-insensitive + EN<->AR transliteration + synonyms + altTitles + fuzzy fallback)
    const snapshot = getSmartSearchSnapshot();
    const scoreByItemId = new Map();
    const matchMetaByItemId = new Map();

    // Match visible sections (when no strict item-only filter is applied)
    const fuzzySectionCandidates = [];
    if (includeSections && !rawCategory && !safeYear && !safeType) {
      for (const sDoc of snapshot.sectionDocs) {
        if (!allowedIdSet.has(sDoc.id)) continue;
        if (scopeSection && sDoc.id === Number(scopeSection.id)) continue;
        const m = scoreSmartDocument(queryProfile, sDoc.profile, { allowFuzzy: false });
        if (m.score > 0) {
          const card = serializeSectionCard(sDoc.row, false);
          card._score = m.score * 0.65;
          card._matchType = m.matchType;
          matchedSectionCards.push(card);
        } else {
          fuzzySectionCandidates.push(sDoc);
        }
      }
    }

    // Pass 1: Direct / Compact / Synonym / Transliteration / Phonetic matching across allowed items (including series/season folders!)
    const eligibleDocs = [];
    for (const iDoc of snapshot.itemDocs) {
      if (!allowedIdSet.has(iDoc.sectionId)) continue;
      if (safeYear !== null && iDoc.releaseYear !== safeYear) continue;
      if (safeType) {
        if (safeType === 'movie') {
          if (iDoc.itemType !== 'movie' && iDoc.itemType !== 'video') continue;
        } else if (iDoc.itemType !== safeType) {
          continue;
        }
      }
      if (normCategory && iDoc.categoryNorm !== normCategory && !iDoc.categoryNorm.includes(normCategory)) {
        continue;
      }
      eligibleDocs.push(iDoc);

      const m = scoreSmartDocument(queryProfile, iDoc.profile, { allowFuzzy: false });
      if (m.score > 0) {
        // Slightly prioritize movies & series folders over loose episodes when scores tie
        let bonus = Math.min(14, Math.log10(Number(iDoc.row.views || 0) + 1) * 4.5);
        if (iDoc.itemType === 'movie') bonus += 8;
        else if (iDoc.itemType === 'folder') bonus += (Number(iDoc.row.child_count || 0) > 0 ? 10 : -8);
        scoreByItemId.set(iDoc.id, m.score + bonus);
        matchMetaByItemId.set(iDoc.id, m);
      }
    }

    // Pass 2: Fuzzy Fallback (Levenshtein + Bigram/Trigram Dice + Phonetic Distance + Token Overlap)
    // Only triggers when Pass 1 produced 0 item & section matches so exact queries stay 100% noise-free!
    if (scoreByItemId.size === 0 && matchedSectionCards.length === 0 && queryProfile.compact.length >= 3) {
      for (const iDoc of eligibleDocs) {
        const fm = scoreSmartDocument(queryProfile, iDoc.profile, { allowFuzzy: true });
        if (fm.score > 0) {
          let bonus = Math.min(10, Math.log10(Number(iDoc.row.views || 0) + 1) * 3);
          if (iDoc.itemType === 'movie') bonus += 5;
          else if (iDoc.itemType === 'folder' && Number(iDoc.row.child_count || 0) > 0) bonus += 6;
          scoreByItemId.set(iDoc.id, fm.score + bonus);
          matchMetaByItemId.set(iDoc.id, fm);
        }
      }
      for (const sDoc of fuzzySectionCandidates) {
        const fm = scoreSmartDocument(queryProfile, sDoc.profile, { allowFuzzy: true });
        if (fm.score > 0) {
          const card = serializeSectionCard(sDoc.row, false);
          card._score = fm.score * 0.65;
          card._matchType = 'fuzzy';
          matchedSectionCards.push(card);
        }
      }
      if (scoreByItemId.size > 0 || matchedSectionCards.length > 0) {
        isFuzzyFallback = true;
        matchQuality = 'fuzzy';
        fuzzyNotice = `نتائج قريبة لـ: ${rawQuery}`;
      }
    }

    // Serialize matched item rows with canonical path deduplication
    const matchedEntries = [];
    for (const iDoc of eligibleDocs) {
      const sc = scoreByItemId.get(iDoc.id);
      if (sc === undefined) continue;
      matchedEntries.push({ iDoc, score: sc, meta: matchMetaByItemId.get(iDoc.id) });
    }
    matchedEntries.sort((a, b) => b.score - a.score);

    for (const entry of matchedEntries) {
      const it = entry.iDoc.row;
      const sRow = sectionMap.get(entry.iDoc.sectionId);
      if (!sRow) continue;
      if (it.full_path) {
        const pKey = canonicalPathKey(it.full_path);
        if (seenPaths.has(pKey)) continue;
        seenPaths.add(pKey);
      }
      const card = serializeItemCard(it, sRow, null, { favoriteIds: favSet });
      card._score = entry.score;
      card._matchType = entry.meta ? entry.meta.matchType : 'exact';
      itemCards.push(card);
      if (itemCards.length >= 600) break;
    }

    // Determine helpful approximate-match notice when matched via fuzzy, phonetic, or non-literal typo synonym
    if (!isFuzzyFallback && (itemCards.length > 0 || matchedSectionCards.length > 0)) {
      const topCard = itemCards[0] || matchedSectionCards[0];
      const topType = topCard ? topCard._matchType : 'exact';
      matchQuality = topType || 'exact';
      if (topCard) {
        suggestedTitle = topCard.title || '';
        const topTitleNorm = normalizeArabicSearchText(topCard.title || '');
        const topTitleCompact = toCompactSearchText(topTitleNorm);
        const literalHit = topTitleNorm.includes(normQuery) || (queryProfile.compact.length >= 2 && topTitleCompact.includes(queryProfile.compact));
        if (!literalHit && (topType === 'phonetic' || topType === 'synonym')) {
          fuzzyNotice = `نتائج قريبة لـ: ${rawQuery}`;
        }
      }
    } else if (isFuzzyFallback) {
      const topCard = itemCards[0] || matchedSectionCards[0];
      if (topCard) suggestedTitle = topCard.title || '';
    }
  } else {
    // Pure filter browse (by category, year, section, type) using SQLite indexes directly
    const whereClauses = ['i.is_hidden = 0', `i.section_id IN (${secPlaceholders})`];
    const sqlParams = [...allowedIds];

    if (safeYear !== null) {
      whereClauses.push('i.release_year = ?');
      sqlParams.push(safeYear);
    }
    if (safeType) {
      if (safeType === 'movie') {
        whereClauses.push("i.item_type IN ('movie', 'video')");
      } else {
        whereClauses.push('i.item_type = ?');
        sqlParams.push(safeType);
      }
    } else {
      // Exclude structural container folders unless explicitly filtering by type=folder
      whereClauses.push("i.item_type != 'folder'");
    }

    let orderSql = 'i.latest_activity_ms DESC, i.id DESC';
    if (effectiveSort === 'views' || effectiveSort === 'popular') orderSql = 'i.views DESC, i.latest_activity_ms DESC';
    else if (effectiveSort === 'name' || effectiveSort === 'title') orderSql = 'i.title_norm ASC, i.id ASC';
    else if (effectiveSort === 'name_desc') orderSql = 'i.title_norm DESC, i.id DESC';
    else if (effectiveSort === 'oldest') orderSql = 'i.latest_activity_ms ASC, i.id ASC';
    else if (effectiveSort === 'year') orderSql = 'COALESCE(i.release_year, 0) DESC, i.latest_activity_ms DESC';

    const rows = db.prepare(`
      SELECT i.* FROM library_items i
      WHERE ${whereClauses.join(' AND ')}
      ORDER BY ${orderSql}
      LIMIT 600
    `).all(...sqlParams);

    for (const it of rows) {
      const sRow = sectionMap.get(Number(it.section_id));
      if (!sRow) continue;
      if (normCategory) {
        const itemCatNorm = normalizeArabicSearchText(it.category || sRow.name || '');
        if (itemCatNorm !== normCategory && !itemCatNorm.includes(normCategory)) continue;
      }
      if (it.full_path) {
        const pKey = canonicalPathKey(it.full_path);
        if (seenPaths.has(pKey)) continue;
        seenPaths.add(pKey);
      }
      const card = serializeItemCard(it, sRow, null, { favoriteIds: favSet });
      itemCards.push(card);
    }
  }

  const combined = [...matchedSectionCards, ...itemCards];
  const sortedAll = sortCards(combined, effectiveSort);
  const total = sortedAll.length;
  const totalPages = Math.max(1, Math.ceil(total / safeLimit));
  const clampedPage = Math.min(safePage, totalPages);
  const startIdx = (clampedPage - 1) * safeLimit;
  const pageItems = sortedAll.slice(startIdx, startIdx + safeLimit).map((c) => {
    if ('_score' in c || '_matchType' in c) {
      const copy = { ...c };
      delete copy._score;
      delete copy._matchType;
      return copy;
    }
    return c;
  });

  const result = {
    mode: 'search',
    searchScope: scopeSection ? 'section' : 'global',
    section: scopeSection ? serializeSectionCard(scopeSection, false) : null,
    query: rawQuery,
    normalizedQuery: normQuery,
    isFuzzyFallback,
    matchQuality,
    fuzzyNotice,
    suggestedTitle,
    filters: {
      sectionId: scopeSection ? scopeSection.id : null,
      category: rawCategory,
      year: safeYear,
      type: safeType
    },
    sort: effectiveSort,
    elapsedMs: Date.now() - startedAt,
    fromCache: false,
    pagination: {
      page: clampedPage,
      limit: safeLimit,
      total,
      totalPages,
      hasMore: clampedPage < totalPages
    },
    counts: {
      total,
      items: itemCards.length,
      sections: matchedSectionCards.length,
      folders: sortedAll.filter((c) => c.type === 'folder' || c.kind === 'section').length
    },
    items: pageItems
  };

  setSearchCacheEntry(cacheKey, result);
  return result;
}

function getRecentlyWatchedList(authUser, ownerKey, limit = 40) {
  const safeLimit = Math.max(1, Math.min(100, Number.parseInt(limit, 10) || 40));
  if (!ownerKey) return [];
  const scope = getAllowedSectionScope(authUser, null);
  if (scope.errorStatus || scope.allowedIds.length === 0) return [];
  const { sectionMap } = scope;
  const favSet = getFavoriteItemIds(db, ownerKey);

  // Merge playback_progress (most accurate for videos/movies) and watch_history (for views/reads)
  const progRows = db.prepare(`
    SELECT
      p.item_id, p.video_index, p.subtitle_index, p.position_seconds, p.duration_seconds,
      p.completed, p.updated_at AS watched_at,
      i.*
    FROM playback_progress p
    INNER JOIN library_items i ON i.id = p.item_id
    WHERE p.device_id = ? AND i.is_hidden = 0
    ORDER BY p.updated_at DESC
    LIMIT ?
  `).all(ownerKey, safeLimit * 2);

  const histRows = db.prepare(`
    SELECT
      w.item_id, MAX(w.created_at) AS watched_at,
      i.*
    FROM watch_history w
    INNER JOIN library_items i ON i.id = w.item_id
    WHERE w.owner_key = ? AND w.item_id IS NOT NULL AND i.is_hidden = 0 AND i.item_type != 'folder'
    GROUP BY w.item_id
    ORDER BY watched_at DESC
    LIMIT ?
  `).all(ownerKey, safeLimit * 2);

  const mergedById = new Map();
  for (const r of progRows) {
    const sRow = sectionMap.get(Number(r.section_id));
    if (!sRow) continue;
    const duration = Number(r.duration_seconds || 0);
    const pos = Number(r.position_seconds || 0);
    const percent = duration > 0 ? Math.min(100, Math.round((pos / duration) * 100)) : 0;
    mergedById.set(Number(r.id), {
      watchedMs: parseIsoMs(r.watched_at),
      card: serializeItemCard(r, sRow, null, {
        favoriteIds: favSet,
        watchedAt: r.watched_at,
        resumeProgress: {
          itemId: Number(r.id),
          videoIndex: Number(r.video_index || 0),
          subtitleIndex: Number(r.subtitle_index ?? -1),
          positionSeconds: pos,
          durationSeconds: duration,
          percent,
          completed: Boolean(r.completed),
          updatedAt: r.watched_at
        }
      })
    });
  }

  for (const r of histRows) {
    const iid = Number(r.id);
    const sRow = sectionMap.get(Number(r.section_id));
    if (!sRow) continue;
    const wMs = parseIsoMs(r.watched_at);
    const prev = mergedById.get(iid);
    if (prev) {
      if (wMs > prev.watchedMs) {
        prev.watchedMs = wMs;
        prev.card.watchedAt = r.watched_at;
      }
      continue;
    }
    mergedById.set(iid, {
      watchedMs: wMs,
      card: serializeItemCard(r, sRow, null, {
        favoriteIds: favSet,
        watchedAt: r.watched_at
      })
    });
  }

  return Array.from(mergedById.values())
    .sort((a, b) => b.watchedMs - a.watchedMs || b.card.id - a.card.id)
    .slice(0, safeLimit)
    .map((x) => x.card);
}

function getMostViewedList(authUser, ownerKey = '', { sectionId = null, category = '', year = null, itemType = '', limit = 30 } = {}) {
  const safeLimit = Math.max(1, Math.min(100, Number.parseInt(limit, 10) || 30));
  const scope = getAllowedSectionScope(authUser, sectionId);
  if (scope.errorStatus) return scope;
  const { allowedIds, sectionMap } = scope;
  if (allowedIds.length === 0) return { items: [] };

  const favSet = ownerKey ? getFavoriteItemIds(db, ownerKey) : new Set();
  const ph = allowedIds.map(() => '?').join(', ');
  const where = ["i.is_hidden = 0", "i.item_type != 'folder'", `i.section_id IN (${ph})`];
  const params = [...allowedIds];

  const parsedYear = year !== null && year !== undefined && String(year).trim() !== ''
    ? Number.parseInt(year, 10)
    : null;
  if (Number.isInteger(parsedYear) && parsedYear >= 1920 && parsedYear <= 2040) {
    where.push('i.release_year = ?');
    params.push(parsedYear);
  }
  const safeType = ['movie', 'video', 'audio', 'article', 'download', 'image', 'link'].includes(String(itemType || '').toLowerCase())
    ? String(itemType).toLowerCase()
    : '';
  if (safeType) {
    if (safeType === 'movie') where.push("i.item_type IN ('movie', 'video')");
    else {
      where.push('i.item_type = ?');
      params.push(safeType);
    }
  }

  const rows = db.prepare(`
    SELECT i.* FROM library_items i
    WHERE ${where.join(' AND ')}
    ORDER BY i.views DESC, i.latest_activity_ms DESC, i.id DESC
    LIMIT ?
  `).all(...params, safeLimit * 3);

  const normCat = normalizeArabicSearchText(category || '');
  const items = [];
  for (const r of rows) {
    if (items.length >= safeLimit) break;
    const sRow = sectionMap.get(Number(r.section_id));
    if (!sRow) continue;
    if (normCat) {
      const cNorm = normalizeArabicSearchText(r.category || sRow.name || '');
      if (cNorm !== normCat && !cNorm.includes(normCat)) continue;
    }
    items.push(serializeItemCard(r, sRow, null, { favoriteIds: favSet }));
  }
  return { items };
}

function getAggregatedViewsCache() {
  return getCachedQuery('agg_views_rollup', () => {
    const visibleSections = db.prepare(
      'SELECT id, parent_id, views, section_type, created_at FROM sections WHERE is_hidden = 0'
    ).all();
    const visibleItems = db.prepare(
      'SELECT id, section_id, parent_item_id, item_type, views, latest_activity_ms FROM library_items WHERE is_hidden = 0'
    ).all();

    const childSectionsByParent = new Map();
    const sectionOwnViews = new Map();
    const sectionDirectItemsViews = new Map();
    const sectionLatestMs = new Map();

    for (const s of visibleSections) {
      const sid = Number(s.id);
      sectionOwnViews.set(sid, Number(s.views || 0));
      sectionLatestMs.set(sid, parseIsoMs(s.created_at));
      if (s.parent_id) {
        const pid = Number(s.parent_id);
        if (!childSectionsByParent.has(pid)) childSectionsByParent.set(pid, []);
        childSectionsByParent.get(pid).push(sid);
      }
    }

    const childItemsByParent = new Map();
    const itemOwnViews = new Map();
    const itemLatestMs = new Map();
    const folderIds = [];

    for (const it of visibleItems) {
      const iid = Number(it.id);
      const sid = Number(it.section_id);
      const v = Number(it.views || 0);
      const act = Number(it.latest_activity_ms || 0);
      itemOwnViews.set(iid, v);
      itemLatestMs.set(iid, act);
      sectionDirectItemsViews.set(sid, (sectionDirectItemsViews.get(sid) || 0) + v);
      if (act > (sectionLatestMs.get(sid) || 0)) sectionLatestMs.set(sid, act);
      if (it.item_type === 'folder') folderIds.push(iid);
      if (it.parent_item_id) {
        const pid = Number(it.parent_item_id);
        if (!childItemsByParent.has(pid)) childItemsByParent.set(pid, []);
        childItemsByParent.get(pid).push(iid);
      }
    }

    const folderTotalViews = new Map();
    const folderLatestMs = new Map();
    const computeFolderRollup = (fid, visiting = new Set()) => {
      if (folderTotalViews.has(fid)) {
        return { views: folderTotalViews.get(fid), latestMs: folderLatestMs.get(fid) || 0 };
      }
      if (visiting.has(fid)) return { views: 0, latestMs: 0 };
      visiting.add(fid);
      let total = itemOwnViews.get(fid) || 0;
      let latest = itemLatestMs.get(fid) || 0;
      const children = childItemsByParent.get(fid) || [];
      for (const cid of children) {
        const sub = computeFolderRollup(cid, visiting);
        total += sub.views;
        if (sub.latestMs > latest) latest = sub.latestMs;
      }
      visiting.delete(fid);
      folderTotalViews.set(fid, total);
      folderLatestMs.set(fid, latest);
      return { views: total, latestMs: latest };
    };
    for (const fid of folderIds) {
      computeFolderRollup(fid);
    }

    const sectionTotalViews = new Map();
    const sectionRollupLatestMs = new Map();
    const computeSectionRollup = (sid, visiting = new Set()) => {
      if (sectionTotalViews.has(sid)) {
        return { views: sectionTotalViews.get(sid), latestMs: sectionRollupLatestMs.get(sid) || 0 };
      }
      if (visiting.has(sid)) return { views: 0, latestMs: 0 };
      visiting.add(sid);
      let total = (sectionOwnViews.get(sid) || 0) + (sectionDirectItemsViews.get(sid) || 0);
      let latest = sectionLatestMs.get(sid) || 0;
      const subSecs = childSectionsByParent.get(sid) || [];
      for (const subId of subSecs) {
        const sub = computeSectionRollup(subId, visiting);
        total += sub.views;
        if (sub.latestMs > latest) latest = sub.latestMs;
      }
      visiting.delete(sid);
      sectionTotalViews.set(sid, total);
      sectionRollupLatestMs.set(sid, latest);
      return { views: total, latestMs: latest };
    };
    for (const s of visibleSections) {
      computeSectionRollup(Number(s.id));
    }

    return {
      sectionTotalViews,
      sectionRollupLatestMs,
      folderTotalViews,
      folderLatestMs
    };
  }, 15000);
}

/**
 * Home Page "الأكثر مشاهدة" Showcase:
 * STRICTLY max 4 cards representing ONLY Sections or Series/Collection Folders,
 * ranked descending by total aggregated views (own views + descendant items/subsections).
 * Individual episodes and single movies are completely excluded.
 */
function getHomeMostViewedShowcase(authUser, ownerKey = '', { limit = 4 } = {}) {
  const safeLimit = Math.max(1, Math.min(4, Number.parseInt(limit, 10) || 4));
  const scope = getAllowedSectionScope(authUser, null);
  if (scope.errorStatus) return scope;
  const { allowedIds, sectionMap } = scope;
  if (allowedIds.length === 0) return { items: [] };

  const scopeKey = `mv_home:${allowedIds.join(',')}:${safeLimit}`;
  const baseItems = getCachedQuery(scopeKey, () => {
    const agg = getAggregatedViewsCache();
    const candidates = [];

    for (const sid of allowedIds) {
      const secRow = sectionMap.get(sid);
      if (!secRow) continue;
      const totalViews = Number(agg.sectionTotalViews.get(sid) || 0);
      if (totalViews <= 0) continue;
      const latestMs = Math.max(
        Number(agg.sectionRollupLatestMs.get(sid) || 0),
        parseIsoMs(secRow.created_at)
      );
      candidates.push({ kind: 'section', id: sid, totalViews, latestMs, row: secRow });
    }

    const ph = allowedIds.map(() => '?').join(', ');
    const folderRows = db.prepare(`
      SELECT i.* FROM library_items i
      WHERE i.is_hidden = 0
        AND i.item_type = 'folder'
        AND i.parent_item_id IS NULL
        AND i.section_id IN (${ph})
    `).all(...allowedIds);

    for (const fRow of folderRows) {
      const fid = Number(fRow.id);
      const sRow = sectionMap.get(Number(fRow.section_id));
      if (!sRow) continue;
      const totalViews = Number(agg.folderTotalViews.get(fid) || 0);
      if (totalViews <= 0) continue;
      const latestMs = Math.max(
        Number(agg.folderLatestMs.get(fid) || 0),
        Number(fRow.latest_activity_ms || 0)
      );
      candidates.push({ kind: 'folder', id: fid, totalViews, latestMs, row: fRow, sectionRow: sRow });
    }

    candidates.sort((a, b) => (b.totalViews - a.totalViews) || (b.latestMs - a.latestMs) || (b.id - a.id));

    return candidates.slice(0, safeLimit).map((entry) => {
      if (entry.kind === 'section') {
        const card = serializeSectionCard(entry.row, false);
        return {
          ...card,
          views: entry.totalViews,
          totalViews: entry.totalViews,
          ownViews: Number(entry.row.views || 0),
          mostViewedEntity: 'section'
        };
      }
      const card = serializeItemCard(entry.row, entry.sectionRow, null, { light: true });
      return {
        ...card,
        badgeLabel: entry.sectionRow && entry.sectionRow.section_type === 'series' ? 'مسلسل' : 'مجلد',
        views: entry.totalViews,
        totalViews: entry.totalViews,
        ownViews: Number(entry.row.views || 0),
        mostViewedEntity: 'series_folder'
      };
    });
  }, 15000);

  const favSet = ownerKey ? getFavoriteItemIds(db, ownerKey) : new Set();
  const items = baseItems.map((card) => (
    card.kind === 'item'
      ? { ...card, isFavorite: favSet.has(Number(card.id)) }
      : card
  ));
  return { items };
}

function parseIsoTimestampMs(raw) {
  if (!raw) return 0;
  const num = Number(raw);
  if (Number.isFinite(num) && num > 100000000000) return num;
  const str = String(raw).trim();
  if (!str) return 0;
  const normalized = /^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}/.test(str) && !str.includes('T')
    ? `${str.replace(' ', 'T')}Z`
    : str;
  const parsed = Date.parse(normalized);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

/**
 * Shared classifier for Series Folders vs Individual Movies.
 * Strictly excludes root/sub sections and non-media sections (apps, articles, gallery, audio, downloads).
 */
function collectMediaTitleCandidates(authUser, { sectionId = null, category = '', year = null } = {}) {
  const scope = getAllowedSectionScope(authUser, sectionId);
  if (scope.errorStatus) return scope;
  const { allowedIds, sectionMap } = scope;
  if (allowedIds.length === 0) return { series: [], movies: [], all: [] };

  const parsedYear = year !== null && year !== undefined && String(year).trim() !== ''
    ? Number.parseInt(year, 10)
    : null;
  const normCat = normalizeArabicSearchText(category || '');
  const cacheKey = `media_title_candidates:${allowedIds.join(',')}:${normCat}:${parsedYear || ''}`;

  return getCachedQuery(cacheKey, () => {
    const agg = getAggregatedViewsCache();
    const ph = allowedIds.map(() => '?').join(', ');

    const rows = db.prepare(`
      SELECT i.* FROM library_items i
      WHERE i.is_hidden = 0
        AND i.item_type IN ('folder', 'movie', 'video')
        AND i.section_id IN (${ph})
    `).all(...allowedIds);

    const byId = new Map();
    const childFoldersByParent = new Map();
    const directVideoStatsByParent = new Map();
    const episodeNameRe = /(?:^|[\s._\-\(\[])(?:حلق(?:ه|ة)|ep(?:isode)?|e\d{1,3}|s\d{1,2}e\d{1,3}|موسم|جزء)(?:[\s._\-\)\]\d]|$)/i;

    for (const r of rows) {
      const rid = Number(r.id);
      byId.set(rid, r);
      const pid = r.parent_item_id ? Number(r.parent_item_id) : null;
      if (pid && r.item_type === 'folder') {
        if (!childFoldersByParent.has(pid)) childFoldersByParent.set(pid, []);
        childFoldersByParent.get(pid).push(rid);
      } else if (pid && (r.item_type === 'video' || r.item_type === 'movie')) {
        let st = directVideoStatsByParent.get(pid);
        if (!st) {
          st = { count: 0, latestMs: 0, hasEpisodeMarker: false };
          directVideoStatsByParent.set(pid, st);
        }
        st.count += 1;
        const vidLabel = `${r.custom_title || ''} ${r.title || ''} ${r.raw_name || ''}`;
        if (episodeNameRe.test(vidLabel)) st.hasEpisodeMarker = true;
        const epMs = Math.max(
          Number(r.latest_activity_ms || 0),
          Number(r.disk_mtime_ms || 0),
          parseIsoTimestampMs(r.updated_at),
          parseIsoTimestampMs(r.first_seen_at)
        );
        if (epMs > st.latestMs) st.latestMs = epMs;
      }
    }

    const seriesKeywordRe = /مسلسل|موسم|رمضان|انمي|أنمي|كرتون|حلق|series|season|anime/i;
    const nonMediaSectionTypes = new Set(['apps', 'articles', 'gallery', 'audio', 'downloads']);

    const isSeriesFolderRow = (folderRow, secRow) => {
      const secType = String((secRow && secRow.section_type) || '').toLowerCase();
      const secName = String((secRow && secRow.name) || '');
      const title = String(folderRow.custom_title || folderRow.title || '');
      if (secType === 'series') return true;
      if (nonMediaSectionTypes.has(secType)) return false;
      if (secType === 'movies') return seriesKeywordRe.test(title);
      if (seriesKeywordRe.test(title) || seriesKeywordRe.test(secName)) return true;
      // In mixed/generic media sections, folders with 2+ video episodes, episode-named video, or nested season folders are series
      const rid = Number(folderRow.id);
      const directStat = directVideoStatsByParent.get(rid);
      const directVideos = directStat?.count || 0;
      const subFolders = childFoldersByParent.get(rid) || [];
      if (directVideos >= 2) return true;
      if (directVideos >= 1 && directStat?.hasEpisodeMarker) return true;
      if (subFolders.some((sfId) => (directVideoStatsByParent.get(sfId)?.count || 0) >= 1)) return true;
      return false;
    };

    const rawSeriesFolderIds = new Set();
    for (const r of rows) {
      if (r.item_type !== 'folder') continue;
      const secRow = sectionMap.get(Number(r.section_id));
      if (!secRow) continue;
      if (isSeriesFolderRow(r, secRow)) rawSeriesFolderIds.add(Number(r.id));
    }

    const includedSeriesFolderIds = new Set();
    for (const fid of rawSeriesFolderIds) {
      const fRow = byId.get(fid);
      if (!fRow) continue;
      let ancestorIsSeries = false;
      let cursor = fRow.parent_item_id ? Number(fRow.parent_item_id) : null;
      const seen = new Set([fid]);
      while (cursor && !seen.has(cursor)) {
        seen.add(cursor);
        if (rawSeriesFolderIds.has(cursor)) {
          ancestorIsSeries = true;
          break;
        }
        const pRow = byId.get(cursor);
        cursor = pRow && pRow.parent_item_id ? Number(pRow.parent_item_id) : null;
      }
      if (!ancestorIsSeries) includedSeriesFolderIds.add(fid);
    }

    const coveredSeriesFolderIds = new Set();
    const seriesSubtreeStats = new Map();
    const collectSubtree = (rootFid, currentFid, visited) => {
      if (visited.has(currentFid)) return;
      visited.add(currentFid);
      coveredSeriesFolderIds.add(currentFid);
      const acc = seriesSubtreeStats.get(rootFid);
      const folderNode = byId.get(currentFid);
      if (folderNode) {
        const nodeMs = Math.max(
          Number(folderNode.latest_activity_ms || 0),
          Number(folderNode.disk_mtime_ms || 0),
          parseIsoTimestampMs(folderNode.updated_at),
          parseIsoTimestampMs(folderNode.first_seen_at)
        );
        if (nodeMs > acc.latestSeasonOrSeriesMs) acc.latestSeasonOrSeriesMs = nodeMs;
      }
      const direct = directVideoStatsByParent.get(currentFid);
      if (direct) {
        acc.episodesCount += direct.count;
        if (direct.latestMs > acc.latestEpisodeMs) acc.latestEpisodeMs = direct.latestMs;
      }
      const kids = childFoldersByParent.get(currentFid) || [];
      for (const kid of kids) collectSubtree(rootFid, kid, visited);
    };
    for (const fid of includedSeriesFolderIds) {
      seriesSubtreeStats.set(fid, { episodesCount: 0, latestEpisodeMs: 0, latestSeasonOrSeriesMs: 0 });
      collectSubtree(fid, fid, new Set());
    }

    const series = [];
    const movies = [];
    const all = [];

    for (const r of rows) {
      const rid = Number(r.id);
      const secRow = sectionMap.get(Number(r.section_id));
      if (!secRow) continue;

      if (normCat) {
        const cNorm = normalizeArabicSearchText(r.category || secRow.name || '');
        if (cNorm !== normCat && !cNorm.includes(normCat)) continue;
      }
      if (Number.isInteger(parsedYear) && parsedYear >= 1920 && parsedYear <= 2040) {
        if (Number(r.release_year || 0) !== parsedYear) continue;
      }

      if (r.item_type === 'folder') {
        if (!includedSeriesFolderIds.has(rid)) continue;
        const subStats = seriesSubtreeStats.get(rid) || { episodesCount: 0, latestEpisodeMs: 0, latestSeasonOrSeriesMs: 0 };
        const totalViews = Number(agg.folderTotalViews.get(rid) || r.views || 0);
        // Combine MAX(episode.createdAt/updatedAt/mtime, season.updatedAt, series.updatedAt/createdAt)
        const latestMs = Math.max(
          Number(agg.folderLatestMs.get(rid) || 0),
          Number(subStats.latestEpisodeMs || 0),
          Number(subStats.latestSeasonOrSeriesMs || 0),
          Number(r.latest_activity_ms || 0),
          Number(r.disk_mtime_ms || 0),
          parseIsoTimestampMs(r.updated_at),
          parseIsoTimestampMs(r.first_seen_at)
        );
        const entry = {
          entity: 'series_folder',
          id: rid,
          totalViews,
          latestMs,
          latestEpisodeMs: Number(subStats.latestEpisodeMs || 0),
          episodesCount: subStats.episodesCount,
          row: r,
          sectionRow: secRow
        };
        series.push(entry);
        all.push(entry);
      } else {
        if (r.parent_item_id && coveredSeriesFolderIds.has(Number(r.parent_item_id))) continue;
        const secType = String(secRow.section_type || '').toLowerCase();
        if (nonMediaSectionTypes.has(secType)) continue;
        if (secType === 'series' && r.item_type !== 'movie') continue;
        const latestMs = Math.max(
          Number(r.latest_activity_ms || 0),
          Number(r.disk_mtime_ms || 0),
          parseIsoTimestampMs(r.first_seen_at),
          parseIsoTimestampMs(r.updated_at)
        );
        const entry = {
          entity: 'movie',
          id: rid,
          totalViews: Number(r.views || 0),
          latestMs,
          episodesCount: 0,
          row: r,
          sectionRow: secRow
        };
        movies.push(entry);
        all.push(entry);
      }
    }

    return { series, movies, all };
  }, 15000);
}

/**
 * Most Viewed Titles (Series/Season Folders + Individual Movies ONLY):
 * Strictly excludes root/sub sections and generic non-series category folders.
 * Ranks descending by aggregated views (for series folders) or item views (for movies).
 */
function getMostViewedTitlesList(authUser, ownerKey = '', { sectionId = null, category = '', year = null, limit = 30 } = {}) {
  const safeLimit = Math.max(1, Math.min(120, Number.parseInt(limit, 10) || 30));
  const collected = collectMediaTitleCandidates(authUser, { sectionId, category, year });
  if (collected.errorStatus) return collected;

  const candidates = collected.all.slice();
  candidates.sort((a, b) => (b.totalViews - a.totalViews) || (b.latestMs - a.latestMs) || (b.id - a.id));

  const favSet = ownerKey ? getFavoriteItemIds(db, ownerKey) : new Set();
  const items = candidates.slice(0, safeLimit).map((entry) => {
    const card = serializeItemCard(entry.row, entry.sectionRow, null, { light: true });
    return {
      ...card,
      isFavorite: favSet.has(Number(card.id)),
      badgeLabel: entry.entity === 'series_folder' ? 'مسلسل' : 'فيلم',
      views: entry.totalViews,
      totalViews: entry.totalViews,
      ownViews: Number(entry.row.views || 0),
      mostViewedEntity: entry.entity,
      episodesCount: entry.episodesCount || 0
    };
  });
  return { items };
}

/**
 * Exclusive Series (Theme 3 — حصري المسلسلات):
 * Strictly SERIES ONLY (zero individual movies, zero views > 0 filter).
 * Combines recency of addition, newest episode across all seasons, and view count
 * so any brand-new series or newly added episode appears immediately even with 0 views.
 */
function getExclusiveSeriesList(authUser, ownerKey = '', { sectionId = null, category = '', year = null, limit = 30 } = {}) {
  const safeLimit = Math.max(1, Math.min(120, Number.parseInt(limit, 10) || 30));
  const collected = collectMediaTitleCandidates(authUser, { sectionId, category, year });
  if (collected.errorStatus) return collected;

  const nowMs = Date.now();
  const hotWindowMs = 48 * 60 * 60 * 1000;
  const recentWindowMs = 14 * 24 * 60 * 60 * 1000;
  const list = collected.series.slice();
  const maxViews = list.reduce((m, c) => Math.max(m, Number(c.totalViews || 0)), 0);
  const maxMs = list.reduce((m, c) => Math.max(m, Number(c.latestMs || 0)), 0);
  const minMs = list.reduce((m, c) => (c.latestMs > 0 ? Math.min(m, Number(c.latestMs)) : m), maxMs || 0);
  const spanMs = Math.max(1, maxMs - minMs);

  const scored = list.map((entry) => {
    const viewsNorm = maxViews > 0 ? (Math.log1p(Math.max(0, entry.totalViews)) / Math.log1p(maxViews)) : 0;
    const relRecency = entry.latestMs > 0 ? Math.max(0, Math.min(1, (entry.latestMs - minMs) / spanMs)) : 0;
    const ageMs = entry.latestMs > 0 ? Math.max(0, nowMs - entry.latestMs) : Number.MAX_SAFE_INTEGER;
    const hotBoost = ageMs <= hotWindowMs ? (0.45 + (1 - (ageMs / hotWindowMs)) * 0.30) : 0;
    const recentBoost = ageMs <= recentWindowMs ? (1 - (ageMs / recentWindowMs)) * 0.40 : 0;
    const isRecentlyUpdated = ageMs <= recentWindowMs;
    const score = (relRecency * 0.54) + (viewsNorm * 0.46) + Math.max(hotBoost, recentBoost) + (entry.row.is_exclusive ? 0.12 : 0);
    return { entry, score, isRecentlyUpdated };
  });

  scored.sort((a, b) => (b.score - a.score) || (b.entry.latestMs - a.entry.latestMs) || (b.entry.totalViews - a.entry.totalViews) || (b.entry.id - a.entry.id));

  const favSet = ownerKey ? getFavoriteItemIds(db, ownerKey) : new Set();
  const items = scored.slice(0, safeLimit).map(({ entry, isRecentlyUpdated }) => {
    const card = serializeItemCard(entry.row, entry.sectionRow, null, { light: true });
    const isoUpdated = entry.latestMs > 0 ? new Date(entry.latestMs).toISOString() : (entry.row.updated_at || '');
    const isoEpisode = entry.latestEpisodeMs > 0 ? new Date(entry.latestEpisodeMs).toISOString() : isoUpdated;
    return {
      ...card,
      isFavorite: favSet.has(Number(card.id)),
      badgeLabel: isRecentlyUpdated ? 'حلقات جديدة' : 'مسلسل',
      views: entry.totalViews,
      totalViews: entry.totalViews,
      ownViews: Number(entry.row.views || 0),
      mostViewedEntity: 'series_folder',
      episodesCount: entry.episodesCount || 0,
      updatedAt: isoUpdated,
      lastEpisodeAddedAt: isoEpisode,
      latestActivityMs: entry.latestMs || card.latestActivityMs || 0,
      isRecentlyUpdated,
      exclusiveReason: isRecentlyUpdated && entry.totalViews > 0
        ? 'popular_and_updated'
        : (isRecentlyUpdated ? 'recently_updated' : 'most_viewed')
    };
  });
  return { items };
}

/**
 * Exclusive Movies (Theme 3 — حصري الأفلام):
 * Strictly MOVIES ONLY (zero series/folders, zero views > 0 filter).
 * Combines newest added/updated movies with most-viewed movies so any brand-new movie
 * appears immediately even with 0 views.
 */
function getExclusiveMoviesList(authUser, ownerKey = '', { sectionId = null, category = '', year = null, limit = 30 } = {}) {
  const safeLimit = Math.max(1, Math.min(120, Number.parseInt(limit, 10) || 30));
  const collected = collectMediaTitleCandidates(authUser, { sectionId, category, year });
  if (collected.errorStatus) return collected;

  const nowMs = Date.now();
  const hotWindowMs = 48 * 60 * 60 * 1000;
  const recentWindowMs = 14 * 24 * 60 * 60 * 1000;
  const list = collected.movies.slice();
  const maxViews = list.reduce((m, c) => Math.max(m, Number(c.totalViews || 0)), 0);
  const maxMs = list.reduce((m, c) => Math.max(m, Number(c.latestMs || 0)), 0);
  const minMs = list.reduce((m, c) => (c.latestMs > 0 ? Math.min(m, Number(c.latestMs)) : m), maxMs || 0);
  const spanMs = Math.max(1, maxMs - minMs);

  const scored = list.map((entry) => {
    const viewsNorm = maxViews > 0 ? (Math.log1p(Math.max(0, entry.totalViews)) / Math.log1p(maxViews)) : 0;
    const relRecency = entry.latestMs > 0 ? Math.max(0, Math.min(1, (entry.latestMs - minMs) / spanMs)) : 0;
    const ageMs = entry.latestMs > 0 ? Math.max(0, nowMs - entry.latestMs) : Number.MAX_SAFE_INTEGER;
    const hotBoost = ageMs <= hotWindowMs ? (0.45 + (1 - (ageMs / hotWindowMs)) * 0.30) : 0;
    const recentBoost = ageMs <= recentWindowMs ? (1 - (ageMs / recentWindowMs)) * 0.40 : 0;
    const isRecentlyAdded = ageMs <= recentWindowMs;
    const score = (relRecency * 0.56) + (viewsNorm * 0.44) + Math.max(hotBoost, recentBoost) + (entry.row.is_exclusive ? 0.12 : 0);
    return { entry, score, isRecentlyAdded };
  });

  scored.sort((a, b) => (b.score - a.score) || (b.entry.latestMs - a.entry.latestMs) || (b.entry.totalViews - a.entry.totalViews) || (b.entry.id - a.entry.id));

  const favSet = ownerKey ? getFavoriteItemIds(db, ownerKey) : new Set();
  const items = scored.slice(0, safeLimit).map(({ entry, isRecentlyAdded }) => {
    const card = serializeItemCard(entry.row, entry.sectionRow, null, { light: true });
    const isoAdded = entry.latestMs > 0 ? new Date(entry.latestMs).toISOString() : (entry.row.first_seen_at || entry.row.updated_at || '');
    return {
      ...card,
      isFavorite: favSet.has(Number(card.id)),
      badgeLabel: 'فيلم',
      views: entry.totalViews,
      totalViews: entry.totalViews,
      ownViews: Number(entry.row.views || 0),
      mostViewedEntity: 'movie',
      addedAt: isoAdded,
      latestActivityMs: entry.latestMs || card.latestActivityMs || 0,
      isRecentlyUpdated: isRecentlyAdded,
      exclusiveReason: isRecentlyAdded && entry.totalViews > 0
        ? 'popular_and_new'
        : (isRecentlyAdded ? 'newly_added' : 'most_viewed')
    };
  });
  return { items };
}

// ============================================================================
// 6. Auth, Session Cookie, Login Rate Limiting & RBAC Permissions Middleware
// ============================================================================
const ADMIN_COOKIE_NAME = 'alkamel_admin_sid';
const DEVICE_COOKIE_NAME = 'alkamel_device_id';
const DEVICE_ID_REGEX = /^[a-zA-Z0-9_-]{8,64}$/;
const loginAttemptsByIp = new Map();
const LOGIN_WINDOW_MS = 10 * 60 * 1000;
const LOGIN_MAX_FAILS = 10;

function parseCookies(req) {
  const raw = String(req.headers.cookie || '');
  const map = {};
  if (!raw) return map;
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    try { map[key] = decodeURIComponent(val); } catch (_e) { map[key] = val; }
  }
  return map;
}

function setSessionCookie(res, token, remember = true) {
  const parts = [
    `${ADMIN_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax'
  ];
  if (remember) {
    parts.push(`Max-Age=${14 * 24 * 60 * 60}`);
  }
  res.append('Set-Cookie', parts.join('; '));
}

function clearSessionCookie(res) {
  res.append('Set-Cookie', `${ADMIN_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
}

function resolveClientDeviceId(req, res, issueIfMissing = true) {
  const headerId = String(req.headers['x-alkamel-device'] || '').trim();
  if (DEVICE_ID_REGEX.test(headerId)) return headerId;

  const authUser = getOptionalAuthUser(req);
  if (authUser && authUser.id) return `user_${authUser.id}`;

  const cookies = parseCookies(req);
  const cookieId = String(cookies[DEVICE_COOKIE_NAME] || '').trim();
  if (DEVICE_ID_REGEX.test(cookieId)) return cookieId;

  if (!issueIfMissing) return '';
  const freshId = `dev_${crypto.randomBytes(12).toString('hex')}`;
  if (res) {
    res.append(
      'Set-Cookie',
      `${DEVICE_COOKIE_NAME}=${encodeURIComponent(freshId)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${365 * 24 * 60 * 60}`
    );
  }
  return freshId;
}

function checkLoginRateLimit(ip) {
  const now = Date.now();
  const rec = loginAttemptsByIp.get(ip);
  if (!rec || now - rec.firstFailMs > LOGIN_WINDOW_MS) {
    return { allowed: true };
  }
  if (rec.count >= LOGIN_MAX_FAILS) {
    const waitMin = Math.max(1, Math.ceil((LOGIN_WINDOW_MS - (now - rec.firstFailMs)) / 60000));
    return { allowed: false, waitMin };
  }
  return { allowed: true };
}

const PUBLIC_WRITE_WINDOW_MS = 60 * 1000;
const PUBLIC_WRITE_MAX_PER_WINDOW = 30;
const publicWritesByIp = new Map();

function checkPublicWriteRateLimit(ip) {
  const now = Date.now();
  const key = String(ip || 'unknown');
  const rec = publicWritesByIp.get(key);
  if (!rec || now - rec.windowStart > PUBLIC_WRITE_WINDOW_MS) {
    if (publicWritesByIp.size >= 2000) {
      for (const [k, v] of publicWritesByIp.entries()) {
        if (now - v.windowStart > PUBLIC_WRITE_WINDOW_MS) publicWritesByIp.delete(k);
      }
      if (publicWritesByIp.size >= 2000) {
        const firstKey = publicWritesByIp.keys().next().value;
        if (firstKey !== undefined) publicWritesByIp.delete(firstKey);
      }
    }
    publicWritesByIp.set(key, { count: 1, windowStart: now });
    return { allowed: true };
  }
  if (rec.count >= PUBLIC_WRITE_MAX_PER_WINDOW) {
    return { allowed: false, retrySec: Math.max(5, Math.ceil((PUBLIC_WRITE_WINDOW_MS - (now - rec.windowStart)) / 1000)) };
  }
  rec.count += 1;
  return { allowed: true };
}

function recordLoginFailure(ip) {
  const now = Date.now();
  const rec = loginAttemptsByIp.get(ip);
  if (!rec || now - rec.firstFailMs > LOGIN_WINDOW_MS) {
    if (loginAttemptsByIp.size >= 2000) {
      for (const [k, v] of loginAttemptsByIp.entries()) {
        if (now - v.firstFailMs > LOGIN_WINDOW_MS) loginAttemptsByIp.delete(k);
      }
      if (loginAttemptsByIp.size >= 2000) {
        const firstKey = loginAttemptsByIp.keys().next().value;
        if (firstKey !== undefined) loginAttemptsByIp.delete(firstKey);
      }
    }
    loginAttemptsByIp.set(ip, { count: 1, firstFailMs: now });
  } else {
    rec.count += 1;
  }
}

function clearLoginFailures(ip) {
  loginAttemptsByIp.delete(ip);
}

function extractTokenInfo(req) {
  const auth = String(req.headers.authorization || '');
  if (auth.toLowerCase().startsWith('bearer ')) {
    return { token: auth.slice(7).trim(), viaCookie: false };
  }
  if (req.headers['x-admin-token']) {
    return { token: String(req.headers['x-admin-token']).trim(), viaCookie: false };
  }
  const cookies = parseCookies(req);
  if (cookies[ADMIN_COOKIE_NAME]) {
    return { token: String(cookies[ADMIN_COOKIE_NAME]).trim(), viaCookie: true };
  }
  return { token: '', viaCookie: false };
}

function extractToken(req) {
  return extractTokenInfo(req).token;
}

function isSameOriginMutation(req) {
  const secFetchSite = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase();
  if (secFetchSite === 'cross-site') return false;

  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').trim().toLowerCase();
  const origin = String(req.headers.origin || '').trim();
  if (origin) {
    if (origin.toLowerCase() === 'null') return false;
    try {
      return Boolean(host) && new URL(origin).host.toLowerCase() === host;
    } catch (_e) {
      return false;
    }
  }

  const referer = String(req.headers.referer || '').trim();
  if (referer) {
    try {
      return Boolean(host) && new URL(referer).host.toLowerCase() === host;
    } catch (_e) {
      return false;
    }
  }

  if (req.headers['x-requested-with']) return true;
  // Direct non-browser API clients on LAN without Origin/Referer/Sec-Fetch-Site
  return !secFetchSite || secFetchSite === 'same-origin' || secFetchSite === 'same-site' || secFetchSite === 'none';
}

function getOptionalAuthUser(req) {
  if (req && req._optionalAuthChecked) return req._optionalAuthUser || null;
  const token = extractToken(req);
  const user = token && db ? validateAdminSession(db, token) : null;
  if (req) {
    req._optionalAuthChecked = true;
    req._optionalAuthUser = user;
  }
  return user;
}

function isSectionAllowedForUser(user, sectionRowOrId) {
  if (!user) return true;
  if (isRootAdminRole(user.role)) return true;
  const allowed = Array.isArray(user.allowedSectionIds) ? user.allowedSectionIds : [];
  if (allowed.length === 0) return true;

  const allowedSet = new Set(allowed.map((id) => Number(id)));
  let cur = typeof sectionRowOrId === 'object' && sectionRowOrId !== null
    ? sectionRowOrId
    : db.prepare('SELECT id, parent_id FROM sections WHERE id = ?').get(Number(sectionRowOrId));
  let guard = 0;
  while (cur && guard < 20) {
    if (allowedSet.has(Number(cur.id))) return true;
    if (!cur.parent_id) break;
    cur = db.prepare('SELECT id, parent_id FROM sections WHERE id = ?').get(cur.parent_id);
    guard += 1;
  }
  return false;
}

function requireAuthenticatedUser(req, res, next) {
  const { token, viaCookie } = extractTokenInfo(req);
  if (viaCookie && !['GET', 'HEAD', 'OPTIONS'].includes(req.method) && !isSameOriginMutation(req)) {
    return res.status(403).json({ error: 'CSRF_BLOCKED', message: 'تم رفض الطلب لحماية الجلسة.' });
  }
  const user = validateAdminSession(db, token);
  if (!user) {
    return res.status(401).json({ error: 'UNAUTHORIZED', message: 'يرجى تسجيل الدخول أولاً.' });
  }
  req.authUser = user;
  req.authToken = token;
  return next();
}

function requireAdminAuth(req, res, next) {
  const count = db.prepare('SELECT COUNT(*) AS cnt FROM admin_users WHERE is_active = 1').get();
  if (!count || count.cnt === 0) {
    return res.status(403).json({ error: 'ADMIN_NOT_CONFIGURED', message: 'يرجى إعداد حساب المدير الأول.' });
  }
  const { token, viaCookie } = extractTokenInfo(req);
  if (viaCookie && !['GET', 'HEAD', 'OPTIONS'].includes(req.method) && !isSameOriginMutation(req)) {
    return res.status(403).json({ error: 'CSRF_BLOCKED', message: 'تم رفض الطلب لحماية جلسة الإدارة.' });
  }
  const user = validateAdminSession(db, token);
  if (!user) {
    return res.status(401).json({ error: 'UNAUTHORIZED', message: 'انتهت جلسة الدخول. يرجى تسجيل الدخول مجدداً.' });
  }
  if (!canAccessAdminPanel(user)) {
    return res.status(403).json({
      error: 'ADMIN_ACCESS_DENIED',
      message: 'ليس لهذا الحساب صلاحية الدخول إلى لوحة الإدارة.'
    });
  }
  req.adminUser = user;
  req.adminToken = token;
  next();
}

function requirePermission(permission) {
  return (req, res, next) => {
    if (!req.adminUser) {
      return res.status(401).json({ error: 'UNAUTHORIZED', message: 'يرجى تسجيل الدخول أولاً.' });
    }
    if (!hasPermission(req.adminUser, permission)) {
      return res.status(403).json({
        error: 'FORBIDDEN',
        message: 'ليست لديك صلاحية كافية لتنفيذ هذه العملية.'
      });
    }
    return next();
  };
}

// ============================================================================
// 7. Express App Setup
// ============================================================================
const app = express();
app.disable('x-powered-by');
app.use(createSecurityMiddleware(logger));
app.use(createCompressionMiddleware(1024));
app.use(logger.requestMiddleware());
app.use((req, _res, next) => {
  recordClientActivity(req);
  next();
});
app.use(express.json({ limit: '28mb' }));
app.use(express.urlencoded({ extended: true, limit: '12mb' }));
app.use((req, res, next) => {
  const isDbFrozen = Boolean(serverRuntime.restoreInProgress || (db && typeof db.isRestoreFrozen === 'function' && db.isRestoreFrozen()));
  if (isDbFrozen && req.path.startsWith('/api/')) {
    if (req.path === '/api/health' || req.path.startsWith('/api/admin/database/restore/progress/')) {
      return next();
    }
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Retry-After', '2');
    return res.status(503).json({
      ok: false,
      restoring: true,
      error: 'جاري استعادة النسخة الاحتياطية وتجميد قاعدة البيانات مؤقتاً، يرجى الانتظار بضع ثوانٍ...'
    });
  }
  return next();
});
app.use((req, res, next) => {
  const reqPath = String(req.path || '');
  const isApiReq = reqPath.startsWith('/api/');
  const startHr = isApiReq && typeof process.hrtime?.bigint === 'function' ? process.hrtime.bigint() : null;
  if (startHr !== null) {
    res.once('finish', () => {
      const elapsedMs = Number(process.hrtime.bigint() - startHr) / 1e6;
      recordApiResponseTime(elapsedMs);
    });
  }
  // Track active subscriber browsing/streaming so background jobs automatically yield CPU & I/O
  const isPortalUserTraffic =
    reqPath.startsWith('/api/library/') ||
    reqPath.startsWith('/api/section-poster/') ||
    reqPath.startsWith('/api/item-poster/') ||
    reqPath.startsWith('/api/image/') ||
    reqPath.startsWith('/stream/') ||
    reqPath === '/api/live';
  if (isPortalUserTraffic) {
    serverRuntime.activePortalRequests += 1;
    serverRuntime.lastPortalActivityAt = Date.now();
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      serverRuntime.activePortalRequests = Math.max(0, serverRuntime.activePortalRequests - 1);
      serverRuntime.lastPortalActivityAt = Date.now();
    };
    res.once('finish', release);
    res.once('close', release);
  }
  if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS') {
    const isPerUserOrTelemetry =
      reqPath.startsWith('/api/playback/progress') ||
      reqPath.startsWith('/api/favorites') ||
      reqPath.startsWith('/api/notifications/read') ||
      reqPath.startsWith('/api/public/reports') ||
      reqPath.startsWith('/api/admin/posters/auto-fetch') ||
      /^\/api\/library\/item\/\d+\/view$/i.test(reqPath) ||
      /^\/api\/library\/section\/\d+\/view$/i.test(reqPath) ||
      /^\/api\/live\/\d+\/view$/i.test(reqPath) ||
      /^\/api\/announcements\/\d+\/track$/i.test(reqPath);
    res.once('finish', () => {
      if (res.statusCode >= 200 && res.statusCode < 400) {
        if (isPerUserOrTelemetry) {
          if (/^\/api\/(library\/(item|section)|live)\/\d+\/view$/i.test(reqPath)) {
            queryCacheStore.delete('agg_views');
          }
          return;
        }
        invalidateQueryCache();
      }
    });
  }
  next();
});

const serveActivePosters = (req, res, next) => {
  const hasVersionToken = Boolean(req.query && req.query.v);
  const opts = {
    maxAge: hasVersionToken ? '7d' : '5m',
    etag: true,
    dotfiles: 'deny',
    setHeaders: (staticRes) => {
      staticRes.setHeader(
        'Cache-Control',
        hasVersionToken
          ? 'public, max-age=604800, stale-while-revalidate=86400'
          : 'public, max-age=300, stale-while-revalidate=3600'
      );
    }
  };
  express.static(activePostersDir, opts)(req, res, (err) => {
    if (err) return next(err);
    if (activePostersDir !== POSTERS_DIR) {
      return express.static(POSTERS_DIR, opts)(req, res, next);
    }
    return next();
  });
};
const serveActiveAnnouncements = (req, res, next) => {
  const staticOpts = {
    maxAge: '7d',
    etag: true,
    dotfiles: 'deny',
    setHeaders: (staticRes) => {
      staticRes.setHeader('Cache-Control', 'public, max-age=604800, stale-while-revalidate=86400');
    }
  };
  express.static(activeAnnouncementsDir, staticOpts)(req, res, (err) => {
    if (err) return next(err);
    if (activeAnnouncementsDir !== ANNOUNCEMENTS_DIR) {
      return express.static(ANNOUNCEMENTS_DIR, staticOpts)(req, res, next);
    }
    return next();
  });
};
const serveActiveBanners = (req, res, next) => {
  const staticOpts = {
    maxAge: '7d',
    etag: true,
    dotfiles: 'deny',
    setHeaders: (staticRes) => {
      staticRes.setHeader('Cache-Control', 'public, max-age=604800, stale-while-revalidate=86400');
    }
  };
  express.static(activeBannersDir, staticOpts)(req, res, (err) => {
    if (err) return next(err);
    if (activeBannersDir !== BANNERS_DIR) {
      return express.static(BANNERS_DIR, staticOpts)(req, res, next);
    }
    return next();
  });
};
app.use('/uploads/posters', serveActivePosters);
app.use('/uploads/avatars', express.static(AVATARS_DIR, { maxAge: '7d', etag: true, dotfiles: 'deny' }));
app.use('/uploads/announcements', serveActiveAnnouncements);
app.use('/uploads/banners', serveActiveBanners);
app.use('/posters', serveActivePosters);
app.use('/assets', (req, res, next) => {
  const hasVersionToken = Boolean(req.query && req.query.v);
  return express.static(path.join(PUBLIC_DIR, 'assets'), {
    maxAge: '7d',
    etag: true,
    dotfiles: 'deny',
    setHeaders: (staticRes, filePath) => {
      if (/\.(png|jpe?g|webp|gif|svg|ico|woff2?|ttf)$/i.test(filePath)) {
        staticRes.setHeader('Cache-Control', 'public, max-age=604800, stale-while-revalidate=86400');
      } else if (/\.(css|js)$/i.test(filePath)) {
        staticRes.setHeader(
          'Cache-Control',
          hasVersionToken
            ? 'public, max-age=604800, stale-while-revalidate=86400'
            : 'no-cache, must-revalidate'
        );
      }
    }
  })(req, res, next);
});
// Serve uploaded & built-in portal themes strictly confined inside activeThemesDir/BUILTIN_THEMES_DIR
app.get(/^\/themes\/([a-z0-9][a-z0-9_-]{1,60})(?:\/(.*))?$/i, (req, res) => {
  const themeId = String(req.params[0] || '').trim();
  if (!THEME_ID_RE.test(themeId)) {
    return res.status(404).send('Not Found');
  }
  // Ensure bare /themes/theme-prism-v3 redirects to /themes/theme-prism-v3/ so relative CSS/JS/assets never break
  if (req.params[1] === undefined) {
    const qIdx = req.originalUrl.indexOf('?');
    const qs = qIdx >= 0 ? req.originalUrl.slice(qIdx) : '';
    return res.redirect(302, `/themes/${encodeURIComponent(themeId)}/${qs}`);
  }
  const rawSub = String(req.params[1] || 'index.html');
  let decodedSub = rawSub;
  try { decodedSub = decodeURIComponent(rawSub); } catch (_e) { return res.status(400).send('Bad Request'); }
  const assetPath = resolveThemeAssetPath(activeThemesDir, themeId, decodedSub || 'index.html', BUILTIN_THEMES_DIR);
  if (!assetPath || !fs.existsSync(assetPath)) {
    return res.status(404).send('Not Found');
  }
  let stat;
  try { stat = fs.statSync(assetPath); } catch (_e) { return res.status(404).send('Not Found'); }
  if (!stat.isFile()) return res.status(404).send('Not Found');
  const lowerPath = assetPath.toLowerCase();
  const hasVersionToken = Boolean(req.query && req.query.v);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (lowerPath.endsWith('.html') || lowerPath.endsWith('.htm')) {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
    res.setHeader('Pragma', 'no-cache');
    try {
      let html = fs.readFileSync(assetPath, 'utf8');
      if (!/<base\s+href=/i.test(html) && /<head[^>]*>/i.test(html)) {
        html = html.replace(/<head([^>]*)>/i, `<head$1>\n  <base href="/themes/${encodeURIComponent(themeId)}/" />`);
      }
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return res.send(html);
    } catch (_e) {
      return res.sendFile(assetPath);
    }
  } else if (/\.(css|js)$/i.test(lowerPath)) {
    res.setHeader(
      'Cache-Control',
      hasVersionToken
        ? 'public, max-age=604800, stale-while-revalidate=86400'
        : 'no-cache, must-revalidate'
    );
  } else {
    res.setHeader('Cache-Control', 'public, max-age=604800, stale-while-revalidate=86400');
  }
  return res.sendFile(assetPath);
});

// Dynamic Portal Home Page: serves currently active theme (or admin previewTheme) immediately without server restart
const serveActivePortalRoot = (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  if (!db) {
    return res.sendFile(path.join(PUBLIC_DIR, 'index.html'), { etag: false, lastModified: false });
  }
  let requestedThemeId = '';
  const previewParam = String(req.query?.previewTheme || '').trim();
  if (previewParam) {
    const authUser = getOptionalAuthUser(req);
    if (authUser && canAccessAdminPanel(authUser)) {
      requestedThemeId = previewParam;
    }
  }
  try {
    const resolved = resolvePortalIndexResponse(db, activeThemesDir, PUBLIC_DIR, requestedThemeId);
    res.setHeader('X-Alkamel-Theme', resolved.themeId);
    if (resolved.isDefault || resolved.html === null) {
      return res.sendFile(resolved.filePath, { etag: false, lastModified: false });
    }
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.send(resolved.html);
  } catch (err) {
    logger.warn('تعذر تحميل الواجهة المخصصة — تم الرجوع تلقائياً للواجهة الافتراضية', { error: err.message });
    return res.sendFile(path.join(PUBLIC_DIR, 'index.html'), { etag: false, lastModified: false });
  }
};
app.get('/', serveActivePortalRoot);
app.get('/index.html', serveActivePortalRoot);

const ADMIN_UI_REV = '20261224-1';
function serveAdminSpaPage(_req, res) {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  res.setHeader('X-Alkamel-Admin-Rev', ADMIN_UI_REV);
  return res.sendFile(path.join(PUBLIC_DIR, 'admin.html'), { etag: false, lastModified: false });
}
app.get('/admin.html', serveAdminSpaPage);

app.use(express.static(PUBLIC_DIR, {
  index: 'index.html',
  dotfiles: 'deny',
  etag: true,
  setHeaders: (res, filePath) => {
    const lower = String(filePath || '').toLowerCase();
    if (lower.endsWith('.html') || lower.endsWith('.htm')) {
      res.setHeader('Cache-Control', 'no-cache, must-revalidate');
    } else if (/\.(png|jpe?g|webp|gif|svg|ico|woff2?|ttf)$/i.test(lower)) {
      res.setHeader('Cache-Control', 'public, max-age=604800, stale-while-revalidate=86400');
    } else if (/\.(css|js)$/i.test(lower)) {
      res.setHeader('Cache-Control', 'public, max-age=3600, must-revalidate');
    }
  }
}));

// ============================================================================
// 8. Health, Live Status Page, Config & Public Library APIs
// ============================================================================
app.get('/api/health', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  const serverHost = getConfiguredHost();
  const configuredUrl = formatServerUrl(serverHost, serverRuntime.port);
  const perf = getPerformanceMetricsSummary();
  res.json({
    ok: true,
    ready: Boolean(db) && !serverRuntime.isClosing,
    status: 'running',
    app: APP_CONFIG.app.name,
    version: db ? getSetting(db, 'system_version', APP_CONFIG.app.version) : APP_CONFIG.app.version,
    language: APP_CONFIG.app.language,
    direction: APP_CONFIG.app.direction,
    mode: APP_CONFIG.app.mode,
    serverHost,
    bindHost: serverRuntime.bindHost,
    port: serverRuntime.port,
    configuredUrl,
    statusUrl: `${configuredUrl}/status`,
    adminUrl: `${configuredUrl}/admin`,
    databaseReady: Boolean(db),
    startupDurationMs: serverRuntime.startupDurationMs,
    startupSyncStatus: serverRuntime.startupSyncStatus,
    activeConnections: serverRuntime.activeConnections,
    activeStreams: serverRuntime.activeStreams,
    uptimeSeconds: Math.floor((Date.now() - serverRuntime.startedAtMs) / 1000),
    performance: {
      avgResponseTimeMs: perf.avgResponseTimeMs,
      p95ResponseTimeMs: perf.p95ResponseTimeMs,
      activeTasks: perf.activeTasks.total,
      memoryRssMb: perf.memoryRssMb
    }
  });
});

app.get('/api/status', (_req, res) => {
  const serverHost = getConfiguredHost();
  const configuredUrl = formatServerUrl(serverHost, serverRuntime.port);
  const mem = process.memoryUsage();
  const dbSizeBytes = fs.existsSync(activeDbPath) ? fs.statSync(activeDbPath).size : 0;
  const perf = getPerformanceMetricsSummary();

  const counts = db
    ? getCachedQuery('status_counts', () => {
        const out = { sections: 0, movies: 0, folders: 0, videos: 0, audios: 0, articles: 0, downloads: 0, liveChannels: 0 };
        try {
          out.sections = Number(db.prepare('SELECT COUNT(*) AS cnt FROM sections WHERE is_hidden = 0').get()?.cnt || 0);
          out.liveChannels = Number(db.prepare('SELECT COUNT(*) AS cnt FROM live_channels WHERE is_active = 1').get()?.cnt || 0);
          const grouped = db.prepare('SELECT item_type, COUNT(*) AS cnt FROM library_items WHERE is_hidden = 0 GROUP BY item_type').all();
          for (const row of grouped) {
            const c = Number(row.cnt || 0);
            if (row.item_type === 'movie') out.movies = c;
            else if (row.item_type === 'folder') out.folders = c;
            else if (row.item_type === 'video') out.videos = c;
            else if (row.item_type === 'audio') out.audios = c;
            else if (row.item_type === 'article') out.articles = c;
            else if (row.item_type === 'download') out.downloads = c;
          }
        } catch (_e) { /* ignore */ }
        return out;
      }, 10000)
    : { sections: 0, movies: 0, folders: 0, videos: 0, audios: 0, articles: 0, downloads: 0, liveChannels: 0 };

  res.json({
    ok: true,
    status: 'running',
    timestamp: new Date().toISOString(),
    app: {
      name: APP_CONFIG.app.name,
      version: db ? getSetting(db, 'system_version', APP_CONFIG.app.version) : APP_CONFIG.app.version,
      language: APP_CONFIG.app.language,
      direction: APP_CONFIG.app.direction,
      mode: APP_CONFIG.app.mode,
      runtimeMode: IS_PKG ? 'Windows Standalone EXE' : 'Node.js Runtime'
    },
    network: {
      configuredHost: serverHost,
      bindHost: serverRuntime.bindHost,
      port: serverRuntime.port,
      configuredUrl,
      statusUrl: `${configuredUrl}/status`,
      adminUrl: `${configuredUrl}/admin`,
      lanAddresses: getLanAddresses(),
      singlePortOnly: true
    },
    concurrency: {
      activeConnections: serverRuntime.activeConnections,
      peakConnections: serverRuntime.peakConnections,
      maxConnections: APP_CONFIG.server.maxConnections,
      activeStreams: serverRuntime.activeStreams,
      recentUniqueDevices: getRecentActiveClientsCount()
    },
    performance: perf,
    capabilities: {
      utf8ArabicJson: true,
      httpRangeRequests: true,
      mediaTypesSupported: ['image', 'video', 'audio', 'document', 'article'],
      pathTraversalProtection: true,
      windowsSystemPathProtection: true
    },
    system: {
      platform: process.platform,
      arch: process.arch,
      nodeVersion: process.version,
      hostname: os.hostname(),
      uptimeSeconds: Math.floor((Date.now() - serverRuntime.startedAtMs) / 1000),
      memoryRssMb: Number((mem.rss / (1024 * 1024)).toFixed(1)),
      memoryHeapUsedMb: Number((mem.heapUsed / (1024 * 1024)).toFixed(1)),
      totalSystemMemoryGb: Number((os.totalmem() / (1024 ** 3)).toFixed(2)),
      freeSystemMemoryGb: Number((os.freemem() / (1024 ** 3)).toFixed(2)),
      cpuCores: os.cpus().length
    },
    storage: {
      databaseReady: Boolean(db),
      databaseSizeBytes: dbSizeBytes,
      databaseSizeFormatted: formatFileSize(dbSizeBytes) || '0 B',
      libraryCounts: counts,
      startupDurationMs: serverRuntime.startupDurationMs,
      startupSyncStatus: serverRuntime.startupSyncStatus,
      lastSyncSummary: serverRuntime.lastSyncSummary
    },
    logs: logger.getLogStats()
  });
});

app.get('/favicon.ico', (_req, res) => {
  res.setHeader('Content-Type', 'image/x-icon');
  res.sendFile(path.join(PUBLIC_DIR, 'assets', 'favicon.ico'));
});

app.get('/status', (_req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'status.html'));
});

app.get('/api/public/config', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  const baseConfig = getCachedQuery('public_config_base', () => {
    const serverHost = getConfiguredHost();
    const primaryLanUrl = getPrimaryServerUrl();
    const news = db.prepare('SELECT * FROM news_items WHERE is_active = 1 ORDER BY id DESC LIMIT 5').all();
    const liveChannelsCount = getCachedQuery('active_live_count', () => {
      const row = db.prepare('SELECT COUNT(*) AS cnt FROM live_channels WHERE is_active = 1').get();
      return Number(row?.cnt || 0);
    }, 15000);
    const notifCfg = notificationsService.getNotificationSettings();
    const activePromoBanners = notificationsService.listPromoBanners({ activeOnly: true });
    return {
      siteName: getSetting(db, 'site_name', 'استراحة الكامل'),
      siteSubtitle: getSetting(db, 'site_subtitle', 'المكتبة'),
      language: APP_CONFIG.app.language,
      direction: APP_CONFIG.app.direction,
      serverHost,
      serverPort: serverRuntime.port,
      configuredUrl: formatServerUrl(serverHost, serverRuntime.port),
      defaultTheme: getSetting(db, 'default_theme', 'dark'),
      activeThemeId: getActiveThemeId(db),
      accentColor: getSetting(db, 'accent_color', '#00d2ff'),
      showLiveButton: getSetting(db, 'show_live_button', '1') !== '0',
      liveChannelsCount,
      appPromo: {
        showPromoCard: notifCfg.showAppPromoCard,
        showHeroCta: notifCfg.showAppHeroCta,
        showWideBanner: notifCfg.showAppWideBanner,
        url: notifCfg.appPromoUrl
      },
      promoBanners: {
        enabled: notifCfg.showPromoBannerSlider,
        intervalSec: notifCfg.promoBannerIntervalSec,
        lines: notifCfg.promoBannerLines,
        slides: activePromoBanners
      },
      showNewBadge: getSetting(db, 'show_new_badge', '1') !== '0',
      showViewsCounter: getSetting(db, 'show_views_counter', '1') !== '0',
      globalAllowDownloads: getSetting(db, 'global_allow_downloads', '1') !== '0',
      allowedDownloadExtensions: Array.from(parseAllowedExtensions(getAllowedDownloadExtensionsSetting())),
      chatEnabled: getSetting(db, 'chat_enabled', '1') !== '0',
      primaryLanUrl,
      termsText: getSetting(db, 'terms_text', ''),
      teamText: getSetting(db, 'team_text', ''),
      version: getSetting(db, 'system_version', '2.0.0'),
      news
    };
  }, 10000);
  const liveDlPolicy = resolveEffectiveDownloadPolicy(db, null);
  res.setHeader('X-Alkamel-Cache-Version', String(queryCacheVersion));
  res.json({
    ...baseConfig,
    cacheVersion: queryCacheVersion,
    mediaRevision: mediaAssetRevision,
    globalAllowDownloads: liveDlPolicy.globalAllowDownloads,
    effectiveDownloadsEnabled: liveDlPolicy.allowed,
    downloadPolicy: liveDlPolicy,
    chatOnlineCount: chatEngine.getStats().onlineUsers
  });
});

app.get('/api/public/promo-banners', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const notifCfg = notificationsService.getNotificationSettings();
  const slides = notificationsService.listPromoBanners({ activeOnly: true });
  return res.json({
    ok: true,
    enabled: notifCfg.showPromoBannerSlider,
    intervalSec: notifCfg.promoBannerIntervalSec,
    lines: notifCfg.promoBannerLines,
    slides
  });
});

function getSectionCollagePostersMap(visibleRows) {
  return getCachedQuery(`sec_collage:${activePostersDir}`, () => {
    const map = new Map();
    const rows = db.prepare(`
      SELECT id, section_id, item_type, custom_poster_path, selected_poster_path, disk_poster_path, full_path, external_url, disk_mtime_ms, file_size
      FROM library_items
      WHERE is_hidden = 0
        AND (
          custom_poster_path != ''
          OR selected_poster_path != ''
          OR disk_poster_path != ''
          OR item_type = 'image'
        )
      ORDER BY is_featured DESC, id DESC
      LIMIT 420
    `).all();
    for (const item of rows) {
      const sid = Number(item.section_id);
      if (!sid) continue;
      let list = map.get(sid);
      if (!list) {
        list = [];
        map.set(sid, list);
      }
      if (list.length >= 6) continue;
      const pInfo = getItemPosterInfo(item, null, null);
      if (pInfo && pInfo.hasPoster && pInfo.posterUrl && !list.includes(pInfo.posterUrl)) {
        list.push(pInfo.posterUrl);
      }
    }
    // Include direct section posters so parent sections inherit visual covers from child sections
    const parentById = new Map();
    for (const sec of visibleRows || []) {
      const sid = Number(sec.id);
      if (sec.parent_id) parentById.set(sid, Number(sec.parent_id));
      const secPoster = getSectionPosterInfo(sec);
      if (secPoster && secPoster.hasPoster && secPoster.posterUrl) {
        let list = map.get(sid);
        if (!list) {
          list = [];
          map.set(sid, list);
        }
        if (!list.includes(secPoster.posterUrl)) {
          list.unshift(secPoster.posterUrl);
          if (list.length > 6) list.length = 6;
        }
      }
    }
    for (const [sid, urls] of map.entries()) {
      let pid = parentById.get(sid);
      let hops = 0;
      while (pid && hops < 4) {
        let pList = map.get(pid);
        if (!pList) {
          pList = [];
          map.set(pid, pList);
        }
        for (const u of urls) {
          if (pList.length >= 6) break;
          if (!pList.includes(u)) pList.push(u);
        }
        pid = parentById.get(pid);
        hops += 1;
      }
    }
    return map;
  }, 15000);
}

app.get('/api/library/sections', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const authUser = getOptionalAuthUser(req);
  const scopeKey = authUser
    ? `u:${authUser.id}:${Array.isArray(authUser.allowedSectionIds) ? authUser.allowedSectionIds.join(',') : 'all'}`
    : 'guest';
  const payload = getCachedQuery(`library_sections_tree:${scopeKey}`, () => {
    const allVisible = db.prepare(`
      SELECT * FROM sections
      WHERE is_hidden = 0
      ORDER BY sort_order ASC, id ASC
    `).all().filter((row) => !isSectionEffectivelyHidden(row) && isSectionAllowedForUser(authUser, row));

    const collageMap = getSectionCollagePostersMap(allVisible);
    const visibleIdSet = new Set(allVisible.map((r) => Number(r.id)));
    const byParent = new Map();
    for (const row of allVisible) {
      const rawPid = row.parent_id ? Number(row.parent_id) : 0;
      const pid = rawPid && visibleIdSet.has(rawPid) ? rawPid : 0;
      if (!byParent.has(pid)) byParent.set(pid, []);
      byParent.get(pid).push(row);
    }

    const flatSections = [];
    const buildTree = (parentId = 0, depth = 0) => {
      if (depth > 8) return [];
      const list = byParent.get(parentId) || [];
      return list.map((row) => {
        const serialized = serializeSectionCard(row, false);
        const collagePosters = collageMap.get(Number(row.id)) || [];
        if (collagePosters.length) serialized.collagePosters = collagePosters;
        const card = compactCardForBrowse(serialized);
        flatSections.push({ ...card, depth });
        return {
          ...card,
          depth,
          children: buildTree(Number(row.id), depth + 1)
        };
      });
    };

    const sectionsTree = buildTree(0, 0);
    return { sections: sectionsTree, flatSections };
  }, 15000);
  res.setHeader('X-Alkamel-Cache-Version', String(queryCacheVersion));
  res.json({ ...payload, cacheVersion: queryCacheVersion });
});

// Batched home shelves endpoint (loads up to 12 section shelves in 1 single gzipped HTTP request)
app.get('/api/library/shelves', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const authUser = getOptionalAuthUser(req);
  const ownerKey = resolveClientDeviceId(req, res, true);
  const favSet = ownerKey ? getFavoriteItemIds(db, ownerKey) : new Set();
  const rawIds = String(req.query.ids || '').split(',').map((s) => Number.parseInt(s.trim(), 10))
    .filter((n) => Number.isInteger(n) && n > 0);
  const uniqueIds = Array.from(new Set(rawIds)).slice(0, 12);
  const perLimit = Math.max(1, Math.min(20, Number.parseInt(req.query.limit || '10', 10) || 10));
  if (!uniqueIds.length) return res.json({ shelves: {} });

  const scopeKey = authUser
    ? `u:${authUser.id}:${Array.isArray(authUser.allowedSectionIds) ? authUser.allowedSectionIds.join(',') : 'all'}`
    : 'guest';
  const baseShelves = getCachedQuery(`home_shelves:${scopeKey}:${uniqueIds.join(',')}:${perLimit}`, () => {
    const out = {};
    for (const secId of uniqueIds) {
      const sectionRow = db.prepare('SELECT * FROM sections WHERE id = ?').get(secId);
      if (!sectionRow || isSectionEffectivelyHidden(sectionRow) || !isSectionAllowedForUser(authUser, sectionRow)) {
        out[String(secId)] = [];
        continue;
      }
      const subSections = db.prepare(
        'SELECT * FROM sections WHERE parent_id = ? AND is_hidden = 0 ORDER BY sort_order ASC, id ASC'
      ).all(secId).filter((s) => isSectionAllowedForUser(authUser, s));
      const topItems = db.prepare(`
        SELECT * FROM library_items
        WHERE section_id = ? AND parent_item_id IS NULL AND is_hidden = 0
        ORDER BY latest_activity_ms DESC, id DESC
        LIMIT ?
      `).all(secId, perLimit + 4);
      const cards = [
        ...subSections.map((s) => serializeSectionCard(s, false)),
        ...topItems.map((it) => serializeItemCard(it, sectionRow, null, { light: true }))
      ];
      out[String(secId)] = compactBrowseList(sortCards(cards, 'newest').slice(0, perLimit));
    }
    return out;
  }, 15000);

  const shelves = {};
  for (const [k, list] of Object.entries(baseShelves)) {
    shelves[k] = list.map((c) => (c.kind === 'item' ? { ...c, isFavorite: favSet.has(Number(c.id)) } : c));
  }
  res.json({ shelves });
});

// Mobile/Android Client Compatibility API (/api/items & /api/items/:id/view)
app.get('/api/items', (req, res) => {
  const authUser = getOptionalAuthUser(req);
  const scopeKey = authUser
    ? `u:${authUser.id}:${Array.isArray(authUser.allowedSectionIds) ? authUser.allowedSectionIds.join(',') : 'all'}`
    : 'guest';
  const items = getCachedQuery(`compat_api_items:${scopeKey}`, () => {
    const rows = db.prepare(`
      SELECT i.*, s.name AS section_name, s.section_type AS section_type
      FROM library_items i
      INNER JOIN sections s ON s.id = i.section_id
      WHERE s.is_hidden = 0 AND i.is_hidden = 0 AND i.item_type != 'folder'
      ORDER BY i.is_featured DESC, i.id DESC
      LIMIT 400
    `).all().filter((it) => isSectionAllowedForUser(authUser, it.section_id));

    const categoryFromSectionType = (st, name) => {
      const t = String(st || '').toLowerCase();
      if (t === 'movies') return 'أفلام';
      if (t === 'series') return 'مسلسلات';
      if (t === 'apps') return 'برامج وألعاب';
      if (t === 'audio') return 'صوتيات وإسلاميات';
      if (t === 'articles') return 'مقالات وتقارير';
      if (String(name || '').includes('رياض')) return 'رياضة ومباريات';
      return 'أفلام';
    };

    const mapMediaType = (it) => {
      if (it.item_type === 'audio') return 'audio';
      if (it.item_type === 'article') return 'article';
      if (it.item_type === 'download') return /\.(zip|rar|7z|iso)$/i.test(it.file_name || '') ? 'archive' : 'software';
      return 'video';
    };

    return rows.map((it) => {
      const poster = getItemPosterInfo(it, null, null);
      const streamUrl = it.external_url
        ? it.external_url
        : (it.full_path ? `/stream/item/${it.id}` : null);
      const yearMatch = String(it.custom_title || it.title || '').match(/(20\d{2}|19\d{2})/);
      return {
        id: it.id,
        title: it.custom_title || it.title,
        category: categoryFromSectionType(it.section_type, it.section_name),
        description: it.description || it.subtitle || it.section_name || '',
        posterUrl: poster.hasPoster ? poster.posterUrl : null,
        mediaType: mapMediaType(it),
        duration: it.file_size ? formatFileSize(it.file_size) : '',
        releaseYear: yearMatch ? Number.parseInt(yearMatch[1], 10) : new Date().getFullYear(),
        views: Number(it.views || 0),
        featured: Boolean(it.is_featured),
        streamUrl
      };
    });
  }, 15000);

  res.json({ items });
});

app.post('/api/items/:id/view', (req, res) => {
  const authUser = getOptionalAuthUser(req);
  const id = Number.parseInt(req.params.id, 10);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Invalid item id' });
  const existing = db.prepare('SELECT id, section_id FROM library_items WHERE id = ? AND is_hidden = 0').get(id);
  if (!existing) return res.status(404).json({ error: 'Item not found' });
  if (!isSectionAllowedForUser(authUser, existing.section_id)) {
    return res.status(403).json({ error: 'FORBIDDEN_SECTION' });
  }
  const ownerKey = resolveClientDeviceId(req, res, true);
  db.prepare('UPDATE library_items SET views = views + 1 WHERE id = ?').run(id);
  invalidateSearchCache();
  const row = db.prepare('SELECT id, section_id, title, custom_title, item_type, views FROM library_items WHERE id = ?').get(id);
  if (row) {
    logWatchEvent(db, {
      itemId: row.id,
      sectionId: row.section_id,
      itemTitle: String(row.custom_title || '').trim() || row.title,
      mediaType: row.item_type,
      actionType: 'view',
      clientIp: extractClientIp(req),
      ownerKey
    });
  }
  res.json({ ok: true, views: Number(row?.views || 0) });
});

// ============================================================================
// 7B. Phase 9: Comprehensive Search, Suggestions, Facets, Favorites, Recent & Most Viewed APIs
// ============================================================================
app.get('/api/search', (req, res) => {
  const authUser = getOptionalAuthUser(req);
  const ownerKey = resolveClientDeviceId(req, res, false);
  const result = executeLibrarySearch({
    authUser,
    ownerKey,
    q: req.query.q || '',
    sectionId: req.query.sectionId || null,
    category: req.query.category || '',
    year: req.query.year || null,
    itemType: req.query.type || '',
    sort: String(req.query.sort || '').trim() || (String(req.query.q || '').trim() ? 'relevance' : 'date'),
    page: req.query.page || 1,
    limit: req.query.limit || 60,
    includeSections: String(req.query.includeSections || '1') !== '0'
  });
  if (result.errorStatus) {
    return res.status(result.errorStatus).json({ error: result.errorCode, message: result.errorMessage });
  }
  const facets = getSearchFacets(authUser, req.query.sectionId || null);
  res.json({
    ...result,
    facets: facets.errorStatus ? { sections: [], categories: [], years: [] } : facets
  });
});

app.get('/api/search/suggest', (req, res) => {
  const startedAt = Date.now();
  const authUser = getOptionalAuthUser(req);
  const ownerKey = resolveClientDeviceId(req, res, false);
  const rawQ = String(req.query.q || '').trim().slice(0, 100);
  const limit = Math.max(1, Math.min(15, Number.parseInt(req.query.limit, 10) || 8));
  const sectionId = req.query.sectionId || null;

  if (!rawQ) {
    return res.json({ query: '', suggestions: [], sections: [], categories: [], elapsedMs: Date.now() - startedAt });
  }

  const searchRes = executeLibrarySearch({
    authUser,
    ownerKey,
    q: rawQ,
    sectionId,
    sort: 'relevance',
    page: 1,
    limit: limit + 6,
    includeSections: true
  });
  if (searchRes.errorStatus) {
    return res.status(searchRes.errorStatus).json({ error: searchRes.errorCode, message: searchRes.errorMessage });
  }

  const normQ = normalizeArabicSearchText(rawQ);
  const matchedItems = [];
  const matchedSections = [];
  const matchedCategories = new Map();

  for (const card of searchRes.items) {
    if (card.kind === 'section') {
      if (matchedSections.length < 4) {
        matchedSections.push({
          id: card.id,
          name: card.title,
          subtitle: card.subtitle || '',
          posterUrl: card.posterUrl || null
        });
      }
      continue;
    }
    if (matchedItems.length < limit) {
      matchedItems.push({
        id: card.id,
        title: card.title,
        type: card.type,
        badgeLabel: card.badgeLabel,
        sectionId: card.sectionId,
        sectionName: card.sectionName,
        category: card.category || '',
        releaseYear: card.releaseYear || null,
        posterUrl: card.posterUrl || null,
        hasPoster: Boolean(card.hasPoster),
        views: Number(card.views || 0),
        isFavorite: Boolean(card.isFavorite)
      });
    }
    if (card.category) {
      const catNorm = normalizeArabicSearchText(card.category);
      if (catNorm.includes(normQ) && !matchedCategories.has(card.category)) {
        matchedCategories.set(card.category, (matchedCategories.get(card.category) || 0) + 1);
      }
    }
  }

  // Also check DB categories directly for quick category chips while typing
  const facets = getSearchFacets(authUser, sectionId);
  if (!facets.errorStatus && Array.isArray(facets.categories)) {
    for (const c of facets.categories) {
      if (normalizeArabicSearchText(c.name).includes(normQ)) {
        matchedCategories.set(c.name, c.count);
      }
    }
  }

  res.json({
    query: rawQ,
    normalizedQuery: normQ,
    isFuzzyFallback: Boolean(searchRes.isFuzzyFallback),
    matchQuality: searchRes.matchQuality || 'exact',
    fuzzyNotice: searchRes.fuzzyNotice || '',
    suggestedTitle: searchRes.suggestedTitle || '',
    suggestions: matchedItems,
    sections: matchedSections,
    categories: Array.from(matchedCategories.entries()).slice(0, 5).map(([name, count]) => ({ name, count })),
    totalMatches: searchRes.counts.total,
    elapsedMs: Date.now() - startedAt
  });
});

app.get('/api/search/facets', (req, res) => {
  const authUser = getOptionalAuthUser(req);
  const facets = getSearchFacets(authUser, req.query.sectionId || null);
  if (facets.errorStatus) {
    return res.status(facets.errorStatus).json({ error: facets.errorCode, message: facets.errorMessage });
  }
  res.json(facets);
});

app.get('/api/favorites', (req, res) => {
  const authUser = getOptionalAuthUser(req);
  const ownerKey = resolveClientDeviceId(req, res, true);
  const scope = getAllowedSectionScope(authUser, req.query.sectionId || null);
  if (scope.errorStatus) {
    return res.status(scope.errorStatus).json({ error: scope.errorCode, message: scope.errorMessage });
  }
  const { allowedIds, sectionMap } = scope;
  const sortMode = String(req.query.sort || 'recent').trim();
  const normCategory = normalizeArabicSearchText(req.query.category || '');
  const parsedYear = req.query.year ? Number.parseInt(req.query.year, 10) : null;

  if (allowedIds.length === 0) {
    return res.json({ items: [], favoriteIds: [], count: 0 });
  }
  const ph = allowedIds.map(() => '?').join(', ');
  const rows = db.prepare(`
    SELECT f.created_at AS favorited_at, i.*
    FROM user_favorites f
    INNER JOIN library_items i ON i.id = f.item_id
    WHERE f.owner_key = ? AND i.is_hidden = 0 AND i.section_id IN (${ph})
    ORDER BY f.created_at DESC, i.id DESC
    LIMIT 300
  `).all(ownerKey, ...allowedIds);

  const cards = [];
  for (const r of rows) {
    const sRow = sectionMap.get(Number(r.section_id));
    if (!sRow) continue;
    if (Number.isInteger(parsedYear) && Number(r.release_year) !== parsedYear) continue;
    if (normCategory) {
      const cNorm = normalizeArabicSearchText(r.category || sRow.name || '');
      if (cNorm !== normCategory && !cNorm.includes(normCategory)) continue;
    }
    const card = serializeItemCard(r, sRow, null, { isFavorite: true });
    card.favoritedAt = r.favorited_at;
    cards.push(card);
  }

  const sorted = sortMode === 'recent' || sortMode === 'default' ? cards : sortCards(cards, sortMode);
  res.json({
    items: sorted,
    favoriteIds: sorted.map((c) => c.id),
    count: sorted.length
  });
});

app.post('/api/favorites/:itemId', (req, res) => {
  const authUser = getOptionalAuthUser(req);
  const itemId = Number.parseInt(req.params.itemId, 10);
  if (!Number.isInteger(itemId) || itemId <= 0) {
    return res.status(400).json({ error: 'معرّف العنصر غير صالح.' });
  }
  const item = db.prepare('SELECT id, section_id, title, custom_title FROM library_items WHERE id = ? AND is_hidden = 0').get(itemId);
  if (!item) return res.status(404).json({ error: 'العنصر غير موجود.' });
  const sec = db.prepare('SELECT * FROM sections WHERE id = ?').get(item.section_id);
  if (!sec || isSectionEffectivelyHidden(sec)) return res.status(404).json({ error: 'القسم غير متاح.' });
  if (!isSectionAllowedForUser(authUser, sec)) {
    return res.status(403).json({ error: 'FORBIDDEN_SECTION', message: 'ليست لديك صلاحية الوصول إلى هذا القسم.' });
  }
  const ownerKey = resolveClientDeviceId(req, res, true);
  const result = toggleFavoriteItem(db, ownerKey, itemId, true);
  res.json({ ok: true, itemId, ...result });
});

app.post('/api/favorites/:itemId/toggle', (req, res) => {
  const authUser = getOptionalAuthUser(req);
  const itemId = Number.parseInt(req.params.itemId, 10);
  if (!Number.isInteger(itemId) || itemId <= 0) {
    return res.status(400).json({ error: 'معرّف العنصر غير صالح.' });
  }
  const item = db.prepare('SELECT id, section_id FROM library_items WHERE id = ? AND is_hidden = 0').get(itemId);
  if (!item) return res.status(404).json({ error: 'العنصر غير موجود.' });
  const sec = db.prepare('SELECT * FROM sections WHERE id = ?').get(item.section_id);
  if (!sec || isSectionEffectivelyHidden(sec)) return res.status(404).json({ error: 'القسم غير متاح.' });
  if (!isSectionAllowedForUser(authUser, sec)) {
    return res.status(403).json({ error: 'FORBIDDEN_SECTION', message: 'ليست لديك صلاحية الوصول إلى هذا القسم.' });
  }
  const ownerKey = resolveClientDeviceId(req, res, true);
  const result = toggleFavoriteItem(db, ownerKey, itemId, null);
  res.json({ ok: true, itemId, ...result });
});

app.delete('/api/favorites/:itemId', (req, res) => {
  const itemId = Number.parseInt(req.params.itemId, 10);
  if (!Number.isInteger(itemId) || itemId <= 0) {
    return res.status(400).json({ error: 'معرّف العنصر غير صالح.' });
  }
  const ownerKey = resolveClientDeviceId(req, res, false);
  const result = ownerKey ? toggleFavoriteItem(db, ownerKey, itemId, false) : { isFavorite: false, count: 0 };
  res.json({ ok: true, itemId, ...result });
});

app.get('/api/recent-watched', (req, res) => {
  const authUser = getOptionalAuthUser(req);
  const ownerKey = resolveClientDeviceId(req, res, true);
  const limit = Math.max(1, Math.min(100, Number.parseInt(req.query.limit, 10) || 40));
  const items = getRecentlyWatchedList(authUser, ownerKey, limit);
  res.json({ items, count: items.length });
});

app.delete('/api/recent-watched/:itemId', (req, res) => {
  const itemId = Number.parseInt(req.params.itemId, 10);
  if (!Number.isInteger(itemId) || itemId <= 0) {
    return res.status(400).json({ error: 'معرّف العنصر غير صالح.' });
  }
  const ownerKey = resolveClientDeviceId(req, res, false);
  if (ownerKey) {
    deletePlaybackProgress(db, ownerKey, itemId);
    db.prepare('DELETE FROM watch_history WHERE owner_key = ? AND item_id = ?').run(ownerKey, itemId);
  }
  res.json({ ok: true, itemId });
});

app.delete('/api/recent-watched', (req, res) => {
  const ownerKey = resolveClientDeviceId(req, res, false);
  if (ownerKey) {
    db.prepare('DELETE FROM playback_progress WHERE device_id = ?').run(ownerKey);
    db.prepare('DELETE FROM watch_history WHERE owner_key = ?').run(ownerKey);
  }
  res.json({ ok: true });
});

app.get('/api/most-viewed', (req, res) => {
  const authUser = getOptionalAuthUser(req);
  const ownerKey = resolveClientDeviceId(req, res, false);
  const result = getMostViewedList(authUser, ownerKey, {
    sectionId: req.query.sectionId || null,
    category: req.query.category || '',
    year: req.query.year || null,
    itemType: req.query.type || '',
    limit: req.query.limit || 30
  });
  if (result.errorStatus) {
    return res.status(result.errorStatus).json({ error: result.errorCode, message: result.errorMessage });
  }
  res.json({ items: result.items, count: result.items.length });
});

app.get('/api/library/browse', (req, res) => {
  const authUser = getOptionalAuthUser(req);
  const ownerKey = resolveClientDeviceId(req, res, false);
  const favSet = ownerKey ? getFavoriteItemIds(db, ownerKey) : new Set();
  const sectionIdRaw = String(req.query.sectionId || '').trim();
  const itemIdRaw = String(req.query.itemId || '').trim();
  const allowedSorts = ['default', 'relevance', 'name', 'title', 'name_desc', 'newest', 'date', 'oldest', 'views', 'popular', 'year'];
  const sortMode = allowedSorts.includes(String(req.query.sort || ''))
    ? String(req.query.sort)
    : 'default';
  const q = String(req.query.q || '').trim();
  const category = String(req.query.category || '').trim();
  const yearRaw = String(req.query.year || '').trim();
  const itemTypeRaw = String(req.query.type || '').trim();
  const filter = String(req.query.filter || 'all').trim();

  // Virtual personal & discovery views: Favorites, Recently Watched, Most Viewed
  if (filter === 'favorites') {
    const scope = getAllowedSectionScope(authUser, sectionIdRaw || null);
    if (scope.errorStatus) {
      return res.status(scope.errorStatus).json({ error: scope.errorCode, message: scope.errorMessage });
    }
    const effOwner = ownerKey || resolveClientDeviceId(req, res, true);
    const { allowedIds, sectionMap } = scope;
    let cards = [];
    if (allowedIds.length > 0) {
      const ph = allowedIds.map(() => '?').join(', ');
      const rows = db.prepare(`
        SELECT f.created_at AS favorited_at, i.*
        FROM user_favorites f
        INNER JOIN library_items i ON i.id = f.item_id
        WHERE f.owner_key = ? AND i.is_hidden = 0 AND i.section_id IN (${ph})
        ORDER BY f.created_at DESC, i.id DESC
        LIMIT 300
      `).all(effOwner, ...allowedIds);
      cards = rows
        .map((r) => {
          const sRow = sectionMap.get(Number(r.section_id));
          if (!sRow) return null;
          const card = serializeItemCard(r, sRow, null, { isFavorite: true });
          card.favoritedAt = r.favorited_at;
          return card;
        })
        .filter(Boolean);
    }
    const sorted = sortMode === 'default' ? cards : sortCards(cards, sortMode);
    const paged = applyListPagination(sorted, req.query);
    return res.json({
      mode: 'favorites',
      breadcrumbs: [
        { kind: 'root', id: null, title: 'المكتبة' },
        { kind: 'virtual', id: null, title: 'المفضلة' }
      ],
      counts: { total: sorted.length, folders: 0 },
      pagination: paged.pagination,
      items: compactBrowseList(paged.items)
    });
  }

  if (filter === 'recent') {
    const effOwner = ownerKey || resolveClientDeviceId(req, res, true);
    const cards = getRecentlyWatchedList(authUser, effOwner, 120);
    const sorted = sortMode === 'default' ? cards : sortCards(cards, sortMode);
    const paged = applyListPagination(sorted, req.query);
    return res.json({
      mode: 'recent',
      breadcrumbs: [
        { kind: 'root', id: null, title: 'المكتبة' },
        { kind: 'virtual', id: null, title: 'آخر المشاهدات' }
      ],
      counts: { total: sorted.length, folders: 0 },
      pagination: paged.pagination,
      items: compactBrowseList(paged.items)
    });
  }

  if (filter === 'most_viewed_titles') {
    const mv = getMostViewedTitlesList(authUser, ownerKey, {
      sectionId: sectionIdRaw || null,
      category,
      year: yearRaw || null,
      limit: 120
    });
    if (mv.errorStatus) {
      return res.status(mv.errorStatus).json({ error: mv.errorCode, message: mv.errorMessage });
    }
    const sorted = sortMode === 'default' || sortMode === 'views' ? mv.items : sortCards(mv.items, sortMode);
    const paged = applyListPagination(sorted, req.query);
    return res.json({
      mode: 'most_viewed_titles',
      breadcrumbs: [
        { kind: 'root', id: null, title: 'المكتبة' },
        { kind: 'virtual', id: null, title: 'الأكثر مشاهدة' }
      ],
      counts: { total: sorted.length, folders: 0 },
      pagination: paged.pagination,
      items: compactBrowseList(paged.items)
    });
  }

  if (filter === 'exclusive_series') {
    const ex = getExclusiveSeriesList(authUser, ownerKey, {
      sectionId: sectionIdRaw || null,
      category,
      year: yearRaw || null,
      limit: 120
    });
    if (ex.errorStatus) {
      return res.status(ex.errorStatus).json({ error: ex.errorCode, message: ex.errorMessage });
    }
    const sorted = sortMode === 'default' ? ex.items : sortCards(ex.items, sortMode);
    const paged = applyListPagination(sorted, req.query);
    res.setHeader('X-Alkamel-Cache-Version', String(queryCacheVersion));
    return res.json({
      mode: 'exclusive_series',
      cacheVersion: queryCacheVersion,
      breadcrumbs: [
        { kind: 'root', id: null, title: 'المكتبة' },
        { kind: 'virtual', id: null, title: 'حصري المسلسلات' }
      ],
      counts: { total: sorted.length, folders: sorted.length },
      pagination: paged.pagination,
      items: compactBrowseList(paged.items)
    });
  }

  if (filter === 'exclusive_movies') {
    const ex = getExclusiveMoviesList(authUser, ownerKey, {
      sectionId: sectionIdRaw || null,
      category,
      year: yearRaw || null,
      limit: 120
    });
    if (ex.errorStatus) {
      return res.status(ex.errorStatus).json({ error: ex.errorCode, message: ex.errorMessage });
    }
    const sorted = sortMode === 'default' ? ex.items : sortCards(ex.items, sortMode);
    const paged = applyListPagination(sorted, req.query);
    res.setHeader('X-Alkamel-Cache-Version', String(queryCacheVersion));
    return res.json({
      mode: 'exclusive_movies',
      cacheVersion: queryCacheVersion,
      breadcrumbs: [
        { kind: 'root', id: null, title: 'المكتبة' },
        { kind: 'virtual', id: null, title: 'حصري الأفلام' }
      ],
      counts: { total: sorted.length, folders: 0 },
      pagination: paged.pagination,
      items: compactBrowseList(paged.items)
    });
  }

  if (filter === 'most_viewed') {
    const mv = getMostViewedList(authUser, ownerKey, {
      sectionId: sectionIdRaw || null,
      category,
      year: yearRaw || null,
      itemType: itemTypeRaw,
      limit: 120
    });
    if (mv.errorStatus) {
      return res.status(mv.errorStatus).json({ error: mv.errorCode, message: mv.errorMessage });
    }
    const sorted = sortMode === 'default' || sortMode === 'views' ? mv.items : sortCards(mv.items, sortMode);
    const paged = applyListPagination(sorted, req.query);
    return res.json({
      mode: 'most_viewed',
      breadcrumbs: [
        { kind: 'root', id: null, title: 'المكتبة' },
        { kind: 'virtual', id: null, title: 'الأكثر مشاهدة' }
      ],
      counts: { total: sorted.length, folders: 0 },
      pagination: paged.pagination,
      items: compactBrowseList(paged.items)
    });
  }

  // Search (Global OR Scoped inside a Section, with Arabic normalization + Category/Year/Type filters)
  if (q || category || yearRaw || itemTypeRaw) {
    const searchRes = executeLibrarySearch({
      authUser,
      ownerKey,
      q,
      sectionId: sectionIdRaw || null,
      category,
      year: yearRaw || null,
      itemType: itemTypeRaw,
      sort: sortMode === 'default' ? (q ? 'relevance' : 'date') : sortMode,
      page: req.query.page || 1,
      limit: req.query.limit || 120,
      includeSections: !category && !yearRaw && !itemTypeRaw,
      favoriteIds: favSet
    });
    if (searchRes.errorStatus) {
      return res.status(searchRes.errorStatus).json({ error: searchRes.errorCode, message: searchRes.errorMessage });
    }

    const labelParts = [];
    if (q) labelParts.push(`"${q}"`);
    if (category) labelParts.push(`التصنيف: ${category}`);
    if (yearRaw) labelParts.push(`سنة: ${yearRaw}`);
    const labelText = labelParts.length > 0 ? labelParts.join(' • ') : 'نتائج البحث';

    const crumbs = searchRes.section
      ? [
          ...buildSectionBreadcrumbs(searchRes.section.id),
          { kind: 'virtual', id: null, title: `بحث داخل «${searchRes.section.title}»: ${labelText}` }
        ]
      : [
          { kind: 'root', id: null, title: 'المكتبة' },
          { kind: 'virtual', id: null, title: `نتائج البحث: ${labelText}` }
        ];

    return res.json({
      mode: 'search',
      searchScope: searchRes.searchScope,
      section: searchRes.section,
      parentTarget: searchRes.section ? { kind: 'section', id: searchRes.section.id } : { kind: 'root', id: null },
      breadcrumbs: crumbs,
      query: searchRes.query,
      normalizedQuery: searchRes.normalizedQuery,
      isFuzzyFallback: Boolean(searchRes.isFuzzyFallback),
      matchQuality: searchRes.matchQuality || 'exact',
      fuzzyNotice: searchRes.fuzzyNotice || '',
      suggestedTitle: searchRes.suggestedTitle || '',
      filters: searchRes.filters,
      sort: searchRes.sort,
      elapsedMs: searchRes.elapsedMs,
      pagination: searchRes.pagination,
      counts: searchRes.counts,
      items: compactBrowseList(searchRes.items)
    });
  }

  // Exclusive / Featured collections
  if (filter === 'exclusive' || filter === 'featured') {
    const cards = [];
    const secCache = new Map();
    const getSec = (sid) => {
      if (!secCache.has(sid)) secCache.set(sid, db.prepare('SELECT * FROM sections WHERE id = ?').get(sid));
      return secCache.get(sid);
    };
    const col = filter === 'exclusive' ? 'is_exclusive' : 'is_featured';
    const orderBy = filter === 'featured' ? 'i.featured_order ASC, i.updated_at DESC, i.id DESC' : 'i.id DESC';
    const rows = db.prepare(`
      SELECT i.* FROM library_items i
      INNER JOIN sections s ON s.id = i.section_id
      WHERE s.is_hidden = 0 AND i.is_hidden = 0 AND i.${col} = 1
      ORDER BY ${orderBy} LIMIT 200
    `).all();
    for (const it of rows) {
      const sRow = getSec(it.section_id);
      if (!sRow || isSectionEffectivelyHidden(sRow) || !isSectionAllowedForUser(authUser, sRow)) continue;
      cards.push(serializeItemCard(it, sRow, null, { favoriteIds: favSet }));
    }

    const sorted = filter === 'featured' && sortMode === 'default' ? cards : sortCards(cards, sortMode);
    const paged = applyListPagination(sorted, req.query);
    const label = filter === 'exclusive' ? 'الحصريات' : 'العناصر المميزة';
    return res.json({
      mode: filter,
      searchScope: null,
      breadcrumbs: [
        { kind: 'root', id: null, title: 'المكتبة' },
        { kind: 'virtual', id: null, title: label }
      ],
      counts: {
        total: sorted.length,
        folders: sorted.filter((c) => c.type === 'folder').length
      },
      pagination: paged.pagination,
      items: compactBrowseList(paged.items)
    });
  }

  const browseScopeKey = authUser
    ? `u:${authUser.id}:${Array.isArray(authUser.allowedSectionIds) ? authUser.allowedSectionIds.join(',') : 'all'}`
    : 'guest';

  const resolveBrowseSectionRow = (rawIdentifier) => {
    const raw = String(rawIdentifier || '').trim();
    if (!raw) return null;
    if (/^\d+$/.test(raw)) {
      return db.prepare('SELECT * FROM sections WHERE id = ?').get(Number.parseInt(raw, 10)) || null;
    }
    let decoded = raw;
    try { decoded = decodeURIComponent(raw); } catch (_e) { /* keep raw */ }
    const cleaned = decoded.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').trim();
    if (!cleaned) return null;
    const segments = cleaned.split('/').map((s) => s.trim()).filter(Boolean);
    const tail = segments.length ? segments[segments.length - 1] : cleaned;
    const normFull = normalizeArabicSearchText(cleaned);
    const normTail = normalizeArabicSearchText(tail);
    const allSecs = db.prepare('SELECT * FROM sections WHERE is_hidden = 0 ORDER BY sort_order ASC, id ASC').all();
    const byExactSlug = allSecs.find((s) => String(s.slug || '').toLowerCase() === cleaned.toLowerCase() || String(s.slug || '').toLowerCase() === tail.toLowerCase());
    if (byExactSlug) return byExactSlug;
    const byNormName = allSecs.find((s) => {
      const n = normalizeArabicSearchText(s.name || '');
      return n && (n === normFull || n === normTail);
    });
    if (byNormName) return byNormName;
    return allSecs.find((s) => {
      const n = normalizeArabicSearchText(s.name || '');
      return n && (n.includes(normTail) || normTail.includes(n));
    }) || null;
  };

  // Case A: Browsing inside a nested folder item (short-TTL cached + surgical on-demand disk fallback + live favorite hydration)
  if (itemIdRaw) {
    const itemId = Number.parseInt(itemIdRaw, 10);
    let folderItem = Number.isInteger(itemId) && itemId > 0
      ? db.prepare('SELECT * FROM library_items WHERE id = ? AND is_hidden = 0').get(itemId)
      : null;
    if (!folderItem || (folderItem.item_type !== 'folder' && folderItem.item_type !== 'movie')) {
      return res.status(404).json({
        error: 'FOLDER_NOT_FOUND',
        message: 'المجلد المطلوب غير موجود أو تم نقله.'
      });
    }
    const sectionRow = db.prepare('SELECT * FROM sections WHERE id = ?').get(folderItem.section_id);
    if (!sectionRow || isSectionEffectivelyHidden(sectionRow)) {
      return res.status(404).json({ error: 'SECTION_UNAVAILABLE', message: 'القسم غير متاح حالياً.' });
    }
    if (!isSectionAllowedForUser(authUser, sectionRow)) {
      return res.status(403).json({ error: 'FORBIDDEN_SECTION', message: 'ليست لديك صلاحية الوصول إلى هذا القسم.' });
    }

    // If a movie folder item is opened via ?itemId= (e.g. from cached bookmark/navigation), gracefully return its playable movie card instead of 404
    if (folderItem.item_type === 'movie') {
      // Heal moved/symbol-drifted movie paths (e.g. "2026 هندي" -> "2026 هندي@") automatically
      if (folderItem.full_path && !fs.existsSync(folderItem.full_path)) {
        const healedMovieDir = resolveDiskFolderForItem(db, sectionRow, folderItem);
        if (healedMovieDir) {
          const healedVid = folderItem.selected_video_path
            ? resolveExistingDiskPathFuzzy(folderItem.selected_video_path, { requireDir: false })
            : '';
          const healedSub = folderItem.selected_subtitle_path
            ? resolveExistingDiskPathFuzzy(folderItem.selected_subtitle_path, { requireDir: false })
            : '';
          const healedPoster = folderItem.selected_poster_path
            ? resolveExistingDiskPathFuzzy(folderItem.selected_poster_path, { requireDir: false })
            : '';
          try {
            db.prepare(`
              UPDATE library_items
              SET full_path = ?,
                  selected_video_path = CASE WHEN ? != '' THEN ? ELSE selected_video_path END,
                  selected_subtitle_path = CASE WHEN ? != '' THEN ? ELSE selected_subtitle_path END,
                  selected_poster_path = CASE WHEN ? != '' THEN ? ELSE selected_poster_path END,
                  disk_poster_path = CASE WHEN ? != '' THEN ? ELSE disk_poster_path END,
                  updated_at = datetime('now')
              WHERE id = ?
            `).run(
              healedMovieDir,
              healedVid, healedVid,
              healedSub, healedSub,
              healedPoster, healedPoster,
              healedPoster, healedPoster,
              folderItem.id
            );
            if (typeof db.persist === 'function') db.persist();
            folderItem = db.prepare('SELECT * FROM library_items WHERE id = ?').get(folderItem.id) || folderItem;
          } catch (_mvHealErr) { /* non-fatal */ }
        }
      }
      const parentOfMovie = folderItem.parent_item_id
        ? db.prepare('SELECT * FROM library_items WHERE id = ?').get(folderItem.parent_item_id)
        : null;
      const movieCard = compactCardForBrowse(serializeItemCard(folderItem, sectionRow, parentOfMovie, { light: true }));
      const pagedMovie = applyListPagination([movieCard], req.query);
      res.setHeader('X-Alkamel-Cache-Version', String(queryCacheVersion));
      return res.json({
        mode: 'item',
        title: folderItem.custom_title || folderItem.title || 'فيلم',
        folder: {
          id: folderItem.id,
          title: folderItem.custom_title || folderItem.title || 'فيلم',
          parentItemId: folderItem.parent_item_id ?? null,
          sectionId: folderItem.section_id
        },
        section: compactCardForBrowse(serializeSectionCard(sectionRow, false)),
        parentTarget: folderItem.parent_item_id
          ? { kind: 'item', id: folderItem.parent_item_id }
          : { kind: 'section', id: folderItem.section_id },
        breadcrumbs: buildItemBreadcrumbs(folderItem),
        syncingInBackground: false,
        counts: { total: 1, folders: 0 },
        pagination: pagedMovie.pagination,
        items: pagedMovie.items.map((c) => (c.kind === 'item' ? { ...c, isFavorite: favSet.has(Number(c.id)) } : c))
      });
    }

    const dlCacheKey = resolveEffectiveDownloadPolicy(db, sectionRow).allowed ? 'dl1' : 'dl0';
    const cacheKey = `browse_item:${browseScopeKey}:${folderItem.id}:${sortMode}:${dlCacheKey}`;
    let syncingInBackground = false;

    const loadFolderView = () => {
      let children = db.prepare(
        'SELECT * FROM library_items WHERE parent_item_id = ? AND is_hidden = 0'
      ).all(folderItem.id);

      // Surgical single-folder fallback scan: resolves moved/Unicode/Arabic paths (e.g. "2026 هندي/Kara (2026)"),
      // relinks orphaned DB rows, and indexes ONLY this folder on disk in milliseconds without stalling the section.
      if (children.length === 0 && !serverRuntime.restoreInProgress) {
        try {
          const onDemand = syncFolderOnDemand(db, sectionRow, folderItem, { logger });
          if (onDemand && onDemand.changed) {
            invalidatePortalDataCaches({ bumpAssets: false, clearFs: false });
          }
          const refreshedFolder = db.prepare('SELECT * FROM library_items WHERE id = ? AND is_hidden = 0').get(folderItem.id);
          if (refreshedFolder) folderItem = refreshedFolder;
          children = db.prepare(
            'SELECT * FROM library_items WHERE parent_item_id = ? AND is_hidden = 0'
          ).all(folderItem.id);
        } catch (_onDemandErr) { /* non-fatal */ }
      }

      // If this folder row itself was promoted to 'movie' (single movie folder), expose it as a playable card
      let cards;
      if (children.length === 0 && folderItem.item_type === 'movie') {
        const parentOfMovie = folderItem.parent_item_id
          ? db.prepare('SELECT * FROM library_items WHERE id = ?').get(folderItem.parent_item_id)
          : null;
        cards = [compactCardForBrowse(serializeItemCard(folderItem, sectionRow, parentOfMovie, { light: true }))];
      } else {
        cards = sortCards(
          children.map((c) => compactCardForBrowse(serializeItemCard(c, sectionRow, folderItem, { light: true }))),
          sortMode
        );
      }

      return {
        folder: {
          id: folderItem.id,
          title: folderItem.custom_title || folderItem.title || 'مجلد',
          parentItemId: folderItem.parent_item_id ?? null,
          sectionId: folderItem.section_id
        },
        section: compactCardForBrowse(serializeSectionCard(sectionRow, false)),
        parentTarget: folderItem.parent_item_id
          ? { kind: 'item', id: folderItem.parent_item_id }
          : { kind: 'section', id: folderItem.section_id },
        breadcrumbs: buildItemBreadcrumbs(folderItem),
        foldersCount: cards.filter((c) => c.type === 'folder').length,
        syncingInBackground,
        cards
      };
    };

    const existingEntry = queryCacheStore.get(cacheKey);
    let cachedFolder;
    if (existingEntry && existingEntry.expiresAt > Date.now() && Array.isArray(existingEntry.value?.cards) && existingEntry.value.cards.length > 0) {
      cachedFolder = existingEntry.value;
    } else {
      cachedFolder = loadFolderView();
      // Never lock empty folders into a 45s cache so freshly added or relinked files show up immediately
      if (cachedFolder.cards.length > 0 && !cachedFolder.syncingInBackground) {
        if (queryCacheStore.size >= QUERY_CACHE_MAX_ENTRIES) queryCacheStore.clear();
        queryCacheStore.set(cacheKey, { value: cachedFolder, expiresAt: Date.now() + 45000 });
      }
    }

    const paged = applyListPagination(cachedFolder.cards, req.query);
    res.setHeader('X-Alkamel-Cache-Version', String(queryCacheVersion));
    return res.json({
      mode: 'item',
      title: cachedFolder.folder.title,
      folder: cachedFolder.folder,
      section: cachedFolder.section,
      parentTarget: cachedFolder.parentTarget,
      breadcrumbs: cachedFolder.breadcrumbs,
      syncingInBackground: Boolean(cachedFolder.syncingInBackground || serverRuntime.backgroundRelinkSections.has(sectionRow.id)),
      counts: { total: cachedFolder.cards.length, folders: cachedFolder.foldersCount },
      pagination: paged.pagination,
      items: paged.items.map((c) => (c.kind === 'item' ? { ...c, isFavorite: favSet.has(Number(c.id)) } : c))
    });
  }

  // Case B: Browsing inside a section (supports numeric ID or URL-encoded Arabic section name/path + non-blocking on-demand relink)
  if (sectionIdRaw) {
    let sectionRow = resolveBrowseSectionRow(sectionIdRaw);
    if (!sectionRow || isSectionEffectivelyHidden(sectionRow)) {
      return res.status(404).json({ error: 'SECTION_NOT_FOUND', message: 'القسم غير موجود.' });
    }
    const secId = Number(sectionRow.id);
    if (!isSectionAllowedForUser(authUser, sectionRow)) {
      return res.status(403).json({ error: 'FORBIDDEN_SECTION', message: 'ليست لديك صلاحية الوصول إلى هذا القسم.' });
    }

    const secDlCacheKey = resolveEffectiveDownloadPolicy(db, sectionRow).allowed ? 'dl1' : 'dl0';
    const secCacheKey = `browse_sec:${browseScopeKey}:${secId}:${sortMode}:${secDlCacheKey}`;
    let secSyncingInBg = false;

    const loadSectionView = () => {
      const subSections = db.prepare(
        'SELECT * FROM sections WHERE parent_id = ? AND is_hidden = 0 ORDER BY sort_order ASC, id ASC'
      ).all(secId).filter((s) => isSectionAllowedForUser(authUser, s));
      let topItems = db.prepare(
        'SELECT * FROM library_items WHERE section_id = ? AND parent_item_id IS NULL AND is_hidden = 0'
      ).all(secId);

      // Non-blocking on-demand relink: heals symbol/name-drifted paths (e.g. "2026 هندي" -> "2026 هندي@"),
      // resolves inherited sub-section folder path if scan_paths_json is empty or stale,
      // syncs small/medium sections (<=80 entries) fast inline, and large HDD roots asynchronously in background
      if (topItems.length === 0 && subSections.length === 0 && !serverRuntime.restoreInProgress) {
        let scanPaths = parseScanPaths(sectionRow.scan_paths_json);
        let pathsChanged = false;
        let hasExistingDiskRoot = false;
        const healedScanPaths = [];

        for (const p of scanPaths) {
          const norm = normalizeDiskPath(p);
          if (!norm || isBlockedSystemPath(norm)) {
            healedScanPaths.push(p);
            continue;
          }
          if (fs.existsSync(norm)) {
            hasExistingDiskRoot = true;
            healedScanPaths.push(norm);
          } else {
            const healed = resolveExistingDiskPathFuzzy(norm, { requireDir: true });
            if (healed) {
              hasExistingDiskRoot = true;
              healedScanPaths.push(healed);
              pathsChanged = true;
              try {
                db.prepare('UPDATE library_paths SET disk_path = ? WHERE section_id = ? AND disk_path = ?')
                  .run(healed, secId, norm);
              } catch (_lpHealErr) { /* non-fatal */ }
            } else {
              healedScanPaths.push(p);
            }
          }
        }
        if (pathsChanged) {
          scanPaths = healedScanPaths;
        }

        if (scanPaths.length === 0 || !hasExistingDiskRoot) {
          const resolvedSubDir = resolveSubSectionDiskFolder(db, sectionRow);
          if (resolvedSubDir) {
            scanPaths = [resolvedSubDir];
            hasExistingDiskRoot = true;
            pathsChanged = true;
          }
        }

        if (pathsChanged) {
          try {
            const nextJson = JSON.stringify(scanPaths);
            db.prepare("UPDATE sections SET scan_paths_json = ?, updated_at = datetime('now') WHERE id = ?")
              .run(nextJson, secId);
            if (typeof db.persist === 'function') db.persist();
            sectionRow = { ...sectionRow, scan_paths_json: nextJson };
          } catch (_subPathErr) { /* non-fatal */ }
        }

        const relinkKey = `section:${secId}`;
        const lastAttempt = Number(serverRuntime.browseRelinkCooldown.get(relinkKey) || 0);
        if (pathsChanged || Date.now() - lastAttempt > 10000) {
          if (serverRuntime.browseRelinkCooldown.size >= 400) {
            const oldestKey = serverRuntime.browseRelinkCooldown.keys().next().value;
            if (oldestKey !== undefined) serverRuntime.browseRelinkCooldown.delete(oldestKey);
          }
          serverRuntime.browseRelinkCooldown.set(relinkKey, Date.now());
          let totalRootEntries = 0;
          hasExistingDiskRoot = false;
          for (const p of scanPaths) {
            const norm = normalizeDiskPath(p);
            if (norm && !isBlockedSystemPath(norm) && fs.existsSync(norm)) {
              hasExistingDiskRoot = true;
              try {
                totalRootEntries += fs.readdirSync(norm).length;
              } catch (_e) {}
            }
          }
          if (hasExistingDiskRoot && totalRootEntries > 0) {
            if (totalRootEntries <= 80 && !serverRuntime.backgroundRelinkSections.has(secId)) {
              try {
                syncSection(db, sectionRow, { logger });
                topItems = db.prepare(
                  'SELECT * FROM library_items WHERE section_id = ? AND parent_item_id IS NULL AND is_hidden = 0'
                ).all(secId);
              } catch (_secSyncErr) { /* non-fatal */ }
            } else {
              secSyncingInBg = true;
              if (!serverRuntime.backgroundRelinkSections.has(secId)) {
                serverRuntime.backgroundRelinkSections.add(secId);
                setImmediate(() => {
                  try {
                    syncSection(db, sectionRow, { logger });
                    invalidatePortalDataCaches({ bumpAssets: false, clearFs: false });
                  } catch (_bgSecErr) { /* non-fatal */ } finally {
                    serverRuntime.backgroundRelinkSections.delete(secId);
                  }
                });
              }
            }
          }
        } else if (serverRuntime.backgroundRelinkSections.has(secId)) {
          secSyncingInBg = true;
        }
      }

      const cards = sortCards([
        ...subSections.map((s) => compactCardForBrowse(serializeSectionCard(s, false))),
        ...topItems.map((it) => compactCardForBrowse(serializeItemCard(it, sectionRow, null, { light: true })))
      ], sortMode);
      const parentAllowed = sectionRow.parent_id && isSectionAllowedForUser(authUser, sectionRow.parent_id);
      return {
        section: compactCardForBrowse(serializeSectionCard(sectionRow, false)),
        parentTarget: parentAllowed ? { kind: 'section', id: sectionRow.parent_id } : { kind: 'root', id: null },
        breadcrumbs: buildSectionBreadcrumbs(secId),
        foldersCount: cards.filter((c) => c.type === 'folder').length,
        syncingInBackground: secSyncingInBg,
        cards
      };
    };

    const existingSecEntry = queryCacheStore.get(secCacheKey);
    let cachedSec;
    if (existingSecEntry && existingSecEntry.expiresAt > Date.now() && Array.isArray(existingSecEntry.value?.cards) && existingSecEntry.value.cards.length > 0) {
      cachedSec = existingSecEntry.value;
    } else {
      cachedSec = loadSectionView();
      if (cachedSec.cards.length > 0 && !cachedSec.syncingInBackground) {
        if (queryCacheStore.size >= QUERY_CACHE_MAX_ENTRIES) queryCacheStore.clear();
        queryCacheStore.set(secCacheKey, { value: cachedSec, expiresAt: Date.now() + 45000 });
      }
    }

    const paged = applyListPagination(cachedSec.cards, req.query);
    res.setHeader('X-Alkamel-Cache-Version', String(queryCacheVersion));
    return res.json({
      mode: 'section',
      syncingInBackground: Boolean(cachedSec.syncingInBackground || serverRuntime.backgroundRelinkSections.has(secId)),
      title: sectionRow.name || cachedSec.section.title,
      section: cachedSec.section,
      parentTarget: cachedSec.parentTarget,
      breadcrumbs: cachedSec.breadcrumbs,
      counts: { total: cachedSec.cards.length, folders: cachedSec.foldersCount },
      pagination: paged.pagination,
      items: paged.items.map((c) => (c.kind === 'item' ? { ...c, isFavorite: favSet.has(Number(c.id)) } : c))
    });
  }

  // Case C: Root ("المكتبة") — Short-TTL cached sections + pinned featured, plus recently watched & max-4 most viewed
  const rootScopeKey = browseScopeKey;
  const cards = getCachedQuery(`home_root_secs:${rootScopeKey}:${sortMode}`, () => {
    const allVisibleSecs = db.prepare(
      'SELECT * FROM sections WHERE is_hidden = 0 ORDER BY sort_order ASC, id ASC'
    ).all().filter((s) => !isSectionEffectivelyHidden(s) && isSectionAllowedForUser(authUser, s));
    const allowedVisibleIds = new Set(allVisibleSecs.map((s) => Number(s.id)));
    const topSections = allVisibleSecs.filter((s) => !s.parent_id || !allowedVisibleIds.has(Number(s.parent_id)));
    return sortCards(topSections.map((s) => serializeSectionCard(s, false)), sortMode);
  }, 15000);
  const pagedRoot = applyListPagination(cards, req.query);

  const cachedPinnedRows = getCachedQuery(`home_root_pinned:${rootScopeKey}`, () => {
    const pinnedRows = db.prepare(`
      SELECT i.* FROM library_items i
      INNER JOIN sections s ON s.id = i.section_id
      WHERE s.is_hidden = 0 AND i.is_hidden = 0 AND i.is_featured = 1
      ORDER BY i.featured_order ASC, i.updated_at DESC, i.id DESC
      LIMIT 16
    `).all();
    const secCache = new Map();
    const getSec = (sid) => {
      if (!secCache.has(sid)) secCache.set(sid, db.prepare('SELECT * FROM sections WHERE id = ?').get(sid));
      return secCache.get(sid);
    };
    const filtered = [];
    for (const it of pinnedRows) {
      if (filtered.length >= 8) break;
      const sRow = getSec(it.section_id);
      if (!sRow || isSectionEffectivelyHidden(sRow) || !isSectionAllowedForUser(authUser, sRow)) continue;
      filtered.push({ item: it, section: sRow });
    }
    return filtered;
  }, 15000);
  const pinnedFeatured = cachedPinnedRows.map(({ item, section }) =>
    serializeItemCard(item, section, null, { favoriteIds: favSet, light: true })
  );

  const recentlyWatched = ownerKey ? getRecentlyWatchedList(authUser, ownerKey, 6) : [];
  const mvRes = getHomeMostViewedShowcase(authUser, ownerKey, { limit: 4 });
  const mostViewed = Array.isArray(mvRes.items) ? mvRes.items.slice(0, 4) : [];

  res.json({
    mode: 'root',
    parentTarget: null,
    breadcrumbs: [{ kind: 'root', id: null, title: 'المكتبة' }],
    counts: {
      total: cards.length,
      folders: cards.length,
      pinnedFeatured: pinnedFeatured.length,
      recentlyWatched: recentlyWatched.length,
      mostViewed: mostViewed.length,
      favorites: favSet.size
    },
    pagination: pagedRoot.pagination,
    pinnedFeatured: compactBrowseList(pinnedFeatured),
    recentlyWatched: compactBrowseList(recentlyWatched),
    mostViewed: compactBrowseList(mostViewed),
    items: compactBrowseList(pagedRoot.items)
  });
});

app.get('/api/library/item/:id', (req, res) => {
  const authUser = getOptionalAuthUser(req);
  const id = Number.parseInt(req.params.id, 10);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'معرّف العنصر غير صالح.' });
  const item = db.prepare('SELECT * FROM library_items WHERE id = ? AND is_hidden = 0').get(id);
  if (!item) return res.status(404).json({ error: 'العنصر غير موجود.' });
  const sec = db.prepare('SELECT * FROM sections WHERE id = ?').get(item.section_id);
  if (!sec || isSectionEffectivelyHidden(sec)) return res.status(404).json({ error: 'القسم غير متاح.' });
  if (!isSectionAllowedForUser(authUser, sec)) {
    return res.status(403).json({ error: 'FORBIDDEN_SECTION', message: 'ليست لديك صلاحية الوصول إلى هذا القسم.' });
  }
  const parent = item.parent_item_id ? db.prepare('SELECT * FROM library_items WHERE id = ?').get(item.parent_item_id) : null;
  const deviceId = resolveClientDeviceId(req, res, true);
  const favSet = deviceId ? getFavoriteItemIds(db, deviceId) : new Set();

  let siblings = [];
  let prevItem = null;
  let nextItem = null;
  if (['movie', 'video', 'audio', 'image'].includes(item.item_type)) {
    const raw = item.parent_item_id
      ? db.prepare("SELECT * FROM library_items WHERE parent_item_id = ? AND item_type IN ('movie', 'video', 'audio', 'image') AND is_hidden = 0").all(item.parent_item_id)
      : db.prepare("SELECT * FROM library_items WHERE section_id = ? AND parent_item_id IS NULL AND item_type IN ('movie', 'video', 'audio', 'image') AND is_hidden = 0").all(item.section_id);
    siblings = sortCards(raw.map((r) => serializeItemCard(r, sec, parent, { favoriteIds: favSet })), 'default');
    const curIdx = siblings.findIndex((s) => Number(s.id) === Number(item.id));
    if (curIdx > 0) {
      const p = siblings[curIdx - 1];
      prevItem = { id: p.id, title: p.title, type: p.type, posterUrl: p.posterUrl, badgeLabel: p.badgeLabel };
    }
    if (curIdx >= 0 && curIdx < siblings.length - 1) {
      const n = siblings[curIdx + 1];
      nextItem = { id: n.id, title: n.title, type: n.type, posterUrl: n.posterUrl, badgeLabel: n.badgeLabel };
    }
  }

  const resumeProgress = deviceId ? getPlaybackProgress(db, deviceId, item.id) : null;
  const isFavorite = favSet.has(Number(item.id));

  res.json({
    item: serializeItemCard(item, sec, parent, { isFavorite, resumeProgress }),
    sectionName: sec ? sec.name : '',
    breadcrumbs: buildItemBreadcrumbs(item),
    siblings,
    prevItem,
    nextItem,
    resumeProgress,
    isFavorite
  });
});

// Per-device / per-user playback position persistence APIs
app.get('/api/playback/progress', (req, res) => {
  const deviceId = resolveClientDeviceId(req, res, true);
  const progressMap = deviceId ? getDevicePlaybackProgressMap(db, deviceId) : {};
  res.json({ progressMap });
});

app.get('/api/playback/progress/:itemId', (req, res) => {
  const itemId = Number.parseInt(req.params.itemId, 10);
  if (!Number.isInteger(itemId) || itemId <= 0) {
    return res.status(400).json({ error: 'معرّف العنصر غير صالح.' });
  }
  const deviceId = resolveClientDeviceId(req, res, true);
  const progress = deviceId ? getPlaybackProgress(db, deviceId, itemId) : null;
  res.json({ progress });
});

app.post('/api/playback/progress', express.text({ type: 'text/plain', limit: '4kb' }), (req, res) => {
  let payload = req.body;
  if (typeof payload === 'string') {
    try { payload = JSON.parse(payload); } catch (_e) { payload = null; }
  }
  if (!payload || typeof payload !== 'object') {
    return res.status(400).json({ error: 'بيانات موضع المشاهدة غير صالحة.' });
  }

  const itemId = Number.parseInt(payload.itemId, 10);
  if (!Number.isInteger(itemId) || itemId <= 0) {
    return res.status(400).json({ error: 'معرّف العنصر غير صالح.' });
  }
  const item = db.prepare('SELECT id, section_id FROM library_items WHERE id = ? AND is_hidden = 0').get(itemId);
  if (!item) return res.status(404).json({ error: 'العنصر غير موجود.' });
  const sec = db.prepare('SELECT is_hidden FROM sections WHERE id = ?').get(item.section_id);
  if (!sec || sec.is_hidden) return res.status(404).json({ error: 'القسم غير متاح.' });

  const positionSeconds = Number(payload.positionSeconds);
  const durationSeconds = Number(payload.durationSeconds || 0);
  if (!Number.isFinite(positionSeconds) || positionSeconds < 0 || positionSeconds > 86400) {
    return res.status(400).json({ error: 'قيمة موضع المشاهدة غير صالحة.' });
  }
  if (!Number.isFinite(durationSeconds) || durationSeconds < 0 || durationSeconds > 86400) {
    return res.status(400).json({ error: 'قيمة مدة الفيديو غير صالحة.' });
  }

  const deviceId = resolveClientDeviceId(req, res, true);
  const saved = savePlaybackProgress(db, {
    deviceId,
    itemId,
    videoIndex: payload.videoIndex,
    subtitleIndex: payload.subtitleIndex,
    positionSeconds,
    durationSeconds,
    completed: Boolean(payload.completed)
  });

  res.json({ ok: true, progress: saved });
});

app.delete('/api/playback/progress/:itemId', (req, res) => {
  const itemId = Number.parseInt(req.params.itemId, 10);
  if (!Number.isInteger(itemId) || itemId <= 0) {
    return res.status(400).json({ error: 'معرّف العنصر غير صالح.' });
  }
  const deviceId = resolveClientDeviceId(req, res, false);
  if (deviceId) deletePlaybackProgress(db, deviceId, itemId);
  res.json({ ok: true });
});

app.get('/api/library/article/:id', (req, res) => {
  const authUser = getOptionalAuthUser(req);
  const id = Number.parseInt(req.params.id, 10);
  const item = db.prepare("SELECT * FROM library_items WHERE id = ? AND item_type = 'article' AND is_hidden = 0").get(id);
  if (!item) return res.status(404).json({ error: 'المقالة غير موجودة.' });
  const sec = db.prepare('SELECT * FROM sections WHERE id = ?').get(item.section_id);
  if (!sec || isSectionEffectivelyHidden(sec)) return res.status(404).json({ error: 'القسم غير متاح.' });
  if (!isSectionAllowedForUser(authUser, sec)) {
    return res.status(403).json({ error: 'FORBIDDEN_SECTION', message: 'ليست لديك صلاحية الوصول إلى هذا القسم.' });
  }

  let content = String(item.article_body || '').trim();
  if (!content && item.full_path && isDiskPathAuthorized(item.full_path) && fs.existsSync(item.full_path)) {
    const stat = fs.statSync(item.full_path);
    if (stat.size <= 1024 * 1024) content = fs.readFileSync(item.full_path, 'utf8');
  }

  res.json({
    id: item.id,
    title: String(item.custom_title || '').trim() || item.title,
    subtitle: item.subtitle || (sec ? sec.name : 'مقالات وتقارير'),
    views: Number(item.views || 0),
    content: content || 'لا يوجد نص لهذه المقالة.'
  });
});

app.post('/api/library/section/:id/view', (req, res) => {
  const id = Number.parseInt(req.params.id, 10);
  if (!Number.isFinite(id)) return res.status(400).end();
  db.prepare('UPDATE sections SET views = views + 1 WHERE id = ?').run(id);
  const row = db.prepare('SELECT id, name, views FROM sections WHERE id = ?').get(id);
  if (row) {
    logWatchEvent(db, {
      sectionId: row.id,
      itemTitle: row.name,
      mediaType: 'section',
      actionType: 'browse',
      clientIp: extractClientIp(req)
    });
  }
  res.json({ id, views: Number(row?.views || 0) });
});

app.post('/api/library/item/:id/view', (req, res) => {
  const authUser = getOptionalAuthUser(req);
  const id = Number.parseInt(req.params.id, 10);
  if (!Number.isFinite(id) || id <= 0) return res.status(400).end();
  const existing = db.prepare('SELECT id, section_id FROM library_items WHERE id = ? AND is_hidden = 0').get(id);
  if (!existing) return res.status(404).end();
  if (!isSectionAllowedForUser(authUser, existing.section_id)) {
    return res.status(403).json({ error: 'FORBIDDEN_SECTION' });
  }
  const ownerKey = resolveClientDeviceId(req, res, true);
  db.prepare('UPDATE library_items SET views = views + 1 WHERE id = ?').run(id);
  invalidateSearchCache();
  const row = db.prepare('SELECT id, section_id, title, custom_title, item_type, views FROM library_items WHERE id = ?').get(id);
  if (row) {
    logWatchEvent(db, {
      itemId: row.id,
      sectionId: row.section_id,
      itemTitle: String(row.custom_title || '').trim() || row.title,
      mediaType: row.item_type,
      actionType: row.item_type === 'article' ? 'read' : 'view',
      clientIp: extractClientIp(req),
      ownerKey
    });
  }
  res.json({ id, views: Number(row?.views || 0) });
});

function streamCachedImageFile(req, res, { filePath, isRestricted = false, variant = 'full' }) {
  let stat;
  try {
    stat = fs.statSync(filePath);
    if (!stat.isFile()) return res.status(404).end();
  } catch (_e) {
    return res.status(404).end();
  }

  const safeVariant = ['thumb', 'mobile', 'full'].includes(String(variant || '').toLowerCase())
    ? String(variant).toLowerCase()
    : 'full';
  const meta = getCachedImageMeta(filePath, stat);
  const mimeType = getMimeType(filePath);
  const cacheControl = isRestricted
    ? 'private, max-age=86400, must-revalidate'
    : 'public, max-age=604800, stale-while-revalidate=86400';

  res.setHeader('Content-Type', mimeType);
  res.setHeader('ETag', meta.etag);
  res.setHeader('Last-Modified', meta.lastModified);
  res.setHeader('Cache-Control', cacheControl);
  res.setHeader('Vary', 'Accept, Cookie');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Image-Variant', safeVariant);
  res.setHeader('X-Image-Cache', meta.cacheHit ? 'HIT' : 'MISS');
  if (meta.dimensions) {
    res.setHeader('X-Image-Dimensions', `${meta.dimensions.width}x${meta.dimensions.height}`);
  }

  // Conditional HTTP caching (RFC 9110): 304 Not Modified transfers zero bytes
  if (
    matchesIfNoneMatch(req.headers['if-none-match'], meta.etag) ||
    (!req.headers['if-none-match'] && matchesIfModifiedSince(req.headers['if-modified-since'], stat.mtimeMs))
  ) {
    res.setHeader('X-Image-Cache', 'REVALIDATED-304');
    return res.status(304).end();
  }

  res.setHeader('Content-Length', stat.size);
  res.setHeader('Accept-Ranges', 'bytes');
  if (req.method === 'HEAD') return res.status(200).end();

  // Stream directly from disk in 64KB chunks (never copy large images into RAM)
  return pipeWithOptionalThrottle(
    fs.createReadStream(filePath, { highWaterMark: 64 * 1024 }),
    res,
    req,
    0
  );
}

function buildBrandedSectionFallbackSvg(sec) {
  const name = String(sec?.name || 'قسم').trim();
  const shortLabel = name.slice(0, 12)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
  const norm = name.toLowerCase();
  const type = String(sec?.section_type || '').toLowerCase();
  let glyph = '🎞';
  if (norm.includes('مسلسل') || type === 'series') glyph = '📺';
  else if (norm.includes('فيلم') || norm.includes('افلام') || norm.includes('أفلام') || type === 'movies') glyph = '🎬';
  else if (norm.includes('انمي') || norm.includes('أنمي') || norm.includes('كرتون')) glyph = '✨';
  else if (norm.includes('اسلام') || norm.includes('إسلام') || norm.includes('قران') || norm.includes('قرآن')) glyph = '🕌';
  else if (norm.includes('برامج') || norm.includes('وثائق')) glyph = '🌍';
  else if (type === 'audio' || norm.includes('صوت')) glyph = '🎙';
  else if (type === 'articles' || norm.includes('كتب') || norm.includes('مقال')) glyph = '📚';

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 200" width="200" height="200">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#3B1D6E"/>
      <stop offset="52%" stop-color="#6D28D9"/>
      <stop offset="100%" stop-color="#8B5CF6"/>
    </linearGradient>
  </defs>
  <rect width="200" height="200" rx="28" fill="url(#bg)"/>
  <circle cx="100" cy="84" r="44" fill="#2E1065" fill-opacity="0.72" stroke="#FBBF24" stroke-width="3"/>
  <text x="100" y="99" text-anchor="middle" font-size="42" font-family="Segoe UI Emoji, Apple Color Emoji, sans-serif">${glyph}</text>
  <text x="100" y="164" text-anchor="middle" font-size="20" font-weight="800" fill="#FFFFFF" font-family="Tahoma, Arial, sans-serif">${shortLabel}</text>
</svg>`;
}

function resolveSectionPosterDiskFileCached(sec) {
  if (!sec) return '';
  return getCachedQuery(`sec_poster_file:${sec.id}:${sec.poster_path || ''}:${activePostersDir}`, () => {
    if (sec.poster_path) {
      const safePoster = resolveSafeChildFile(activePostersDir, sec.poster_path) || resolveSafeChildFile(POSTERS_DIR, sec.poster_path);
      if (safePoster) return safePoster;
    }
    for (const p of parseScanPaths(sec.scan_paths_json)) {
      const norm = normalizeDiskPath(p);
      if (norm && !isBlockedSystemPath(norm) && cachedFileExists(norm)) {
        try {
          const found = findFolderPosterFile(fs.readdirSync(norm, { withFileTypes: true }), norm);
          if (found && isDiskPathAuthorized(found)) return found;
        } catch (_e) { /* ignore */ }
      }
    }
    // Fallback to sub-section poster or first valid child item poster so main section circles are never empty
    const descendantIds = getDescendantSectionIds(sec.id);
    if (descendantIds.length > 0) {
      const ph = descendantIds.map(() => '?').join(', ');
      const subWithPoster = db.prepare(`
        SELECT poster_path FROM sections
        WHERE id IN (${ph}) AND id != ? AND is_hidden = 0 AND poster_path != ''
        ORDER BY sort_order ASC, id ASC LIMIT 6
      `).all(...descendantIds, sec.id);
      for (const sRow of subWithPoster) {
        const safeSub = resolveSafeChildFile(activePostersDir, sRow.poster_path) || resolveSafeChildFile(POSTERS_DIR, sRow.poster_path);
        if (safeSub) return safeSub;
      }
      const childWithPoster = db.prepare(`
        SELECT custom_poster_path, selected_poster_path, disk_poster_path FROM library_items
        WHERE section_id IN (${ph}) AND is_hidden = 0
          AND (custom_poster_path != '' OR selected_poster_path != '' OR disk_poster_path != '')
        ORDER BY is_featured DESC, id DESC LIMIT 12
      `).all(...descendantIds);
      for (const it of childWithPoster) {
        if (it.custom_poster_path) {
          const safeIt = resolveSafeChildFile(activePostersDir, it.custom_poster_path) || resolveSafeChildFile(POSTERS_DIR, it.custom_poster_path);
          if (safeIt) return safeIt;
        }
        const diskP = it.selected_poster_path || it.disk_poster_path;
        if (diskP && isDiskPathAuthorized(diskP) && cachedFileExists(diskP)) return diskP;
      }
    }
    return '';
  }, 45000);
}

app.get('/api/section-poster/:id', (req, res) => {
  const id = Number.parseInt(req.params.id, 10);
  const sec = db.prepare('SELECT * FROM sections WHERE id = ?').get(id);
  if (!sec || isSectionEffectivelyHidden(sec)) return res.status(404).end();
  const authUser = getOptionalAuthUser(req);
  if (!isSectionAllowedForUser(authUser, sec)) return res.status(403).end();
  const isRestricted = Boolean(authUser && Array.isArray(authUser.allowedSectionIds) && authUser.allowedSectionIds.length > 0);
  const resolvedFile = resolveSectionPosterDiskFileCached(sec);
  if (resolvedFile) {
    return streamCachedImageFile(req, res, { filePath: resolvedFile, isRestricted, variant: req.query.variant || 'mobile' });
  }
  if (String(req.query.fallback || '') === '1') {
    const svg = buildBrandedSectionFallbackSvg(sec);
    const etag = `"sec-svg-${sec.id}-${mediaAssetRevision}"`;
    res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
    res.setHeader('Cache-Control', isRestricted ? 'private, max-age=86400' : 'public, max-age=86400, stale-while-revalidate=86400');
    res.setHeader('ETag', etag);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (matchesIfNoneMatch(req.headers['if-none-match'], etag)) {
      return res.status(304).end();
    }
    return res.status(200).send(svg);
  }
  return res.status(404).end();
});

app.get('/api/item-poster/:id', (req, res) => {
  const id = Number.parseInt(req.params.id, 10);
  const item = db.prepare('SELECT section_id, parent_item_id, custom_poster_path, selected_poster_path, disk_poster_path, is_hidden FROM library_items WHERE id = ?').get(id);
  if (!item || item.is_hidden) return res.status(404).end();
  const sec = db.prepare('SELECT * FROM sections WHERE id = ?').get(item.section_id);
  if (!sec || isSectionEffectivelyHidden(sec)) return res.status(404).end();
  const authUser = getOptionalAuthUser(req);
  if (!isSectionAllowedForUser(authUser, sec)) return res.status(403).end();
  const isRestricted = Boolean(authUser && Array.isArray(authUser.allowedSectionIds) && authUser.allowedSectionIds.length > 0);
  const variant = req.query.variant || 'mobile';

  if (item.custom_poster_path) {
    const safePoster = resolveSafeChildFile(activePostersDir, item.custom_poster_path) || resolveSafeChildFile(POSTERS_DIR, item.custom_poster_path);
    if (safePoster) return streamCachedImageFile(req, res, { filePath: safePoster, isRestricted, variant });
  }
  const activeDiskPoster = item.selected_poster_path || item.disk_poster_path;
  if (activeDiskPoster && isDiskPathAuthorized(activeDiskPoster) && fs.existsSync(activeDiskPoster)) {
    return streamCachedImageFile(req, res, { filePath: activeDiskPoster, isRestricted, variant });
  }
  if (item.parent_item_id) {
    const parent = db.prepare('SELECT custom_poster_path, selected_poster_path, disk_poster_path FROM library_items WHERE id = ?').get(item.parent_item_id);
    if (parent?.custom_poster_path) {
      const safeParent = resolveSafeChildFile(activePostersDir, parent.custom_poster_path) || resolveSafeChildFile(POSTERS_DIR, parent.custom_poster_path);
      if (safeParent) return streamCachedImageFile(req, res, { filePath: safeParent, isRestricted, variant });
    }
    const parentDiskPoster = parent?.selected_poster_path || parent?.disk_poster_path;
    if (parentDiskPoster && isDiskPathAuthorized(parentDiskPoster) && fs.existsSync(parentDiskPoster)) {
      return streamCachedImageFile(req, res, { filePath: parentDiskPoster, isRestricted, variant });
    }
  }
  res.status(404).end();
});

// Phase 10: Dedicated cached image serving endpoint (mobile / thumb / full variants + ETag 304)
function handleItemImage(req, res) {
  const id = Number.parseInt(req.params.id, 10);
  if (!Number.isFinite(id)) return res.status(400).end();
  const resolved = resolveStreamItem(id);
  if (!resolved) return res.status(404).end();
  const authUser = getOptionalAuthUser(req);
  if (!isSectionAllowedForUser(authUser, resolved.sec)) {
    return res.status(403).json({ error: 'FORBIDDEN_SECTION', message: 'ليست لديك صلاحية الوصول إلى هذا القسم.' });
  }
  const preview = getFilePreviewInfo(resolved.filePath, resolved.item.item_type);
  if (preview.previewType !== 'image') {
    return res.status(400).json({ error: 'NOT_AN_IMAGE', message: 'العنصر المطلوب ليس صورة.' });
  }
  const isRestricted = Boolean(authUser && Array.isArray(authUser.allowedSectionIds) && authUser.allowedSectionIds.length > 0);
  return streamCachedImageFile(req, res, {
    filePath: resolved.filePath,
    isRestricted,
    variant: req.query.variant || 'mobile'
  });
}

app.get('/api/image/:id', handleItemImage);
app.head('/api/image/:id', handleItemImage);

// ============================================================================
// 9. HTTP Range Streaming, Resumable Downloads & File Previews (Zero RAM Copy)
// ============================================================================
function resolveExistingDiskFile(rawPath) {
  if (!rawPath) return '';
  const str = String(rawPath);
  if (fs.existsSync(str)) return str;
  const nfc = str.normalize('NFC');
  if (nfc !== str && fs.existsSync(nfc)) return nfc;
  const nfd = str.normalize('NFD');
  if (nfd !== str && fs.existsSync(nfd)) return nfd;
  return '';
}

function buildSafeContentDisposition(dispositionType, filePath) {
  const fileName = path.basename(String(filePath || 'media'));
  const ext = path.extname(fileName) || '';
  const asciiFallback = fileName
    .replace(/[^\x20-\x7E]/g, '_')
    .replace(/["\\\r\n;]/g, '_')
    .trim() || `file${ext}`;
  const encodedUtf8 = encodeURIComponent(fileName).replace(/[!'()*]/g, (ch) =>
    `%${ch.charCodeAt(0).toString(16).toUpperCase()}`
  );
  return `${dispositionType}; filename="${asciiFallback}"; filename*=UTF-8''${encodedUtf8}`;
}

function resolveStreamItem(itemId, videoIndex = null) {
  const item = db.prepare('SELECT * FROM library_items WHERE id = ? AND is_hidden = 0').get(itemId);
  if (!item || item.item_type === 'folder') return null;
  const sec = db.prepare('SELECT * FROM sections WHERE id = ?').get(item.section_id);
  if (!sec || isSectionEffectivelyHidden(sec)) return null;

  const candidatePaths = [];
  if (item.item_type === 'movie') {
    const assets = parseMovieAssetsJson(item.media_assets_json);
    if (videoIndex !== null) {
      if (!Number.isInteger(videoIndex) || videoIndex < 0 || videoIndex >= assets.videos.length) {
        return null;
      }
      candidatePaths.push(assets.videos[videoIndex].path);
    } else {
      if (item.selected_video_path) candidatePaths.push(item.selected_video_path);
      for (const v of assets.videos) {
        if (v && v.path && !candidatePaths.includes(v.path)) candidatePaths.push(v.path);
      }
      if (item.full_path && !candidatePaths.includes(item.full_path)) candidatePaths.push(item.full_path);
    }
  } else {
    if (videoIndex !== null && videoIndex !== 0) return null;
    if (item.full_path) candidatePaths.push(item.full_path);
  }

  let filePath = '';
  for (const cand of candidatePaths) {
    const existing = resolveExistingDiskFile(cand);
    if (existing && isDiskPathAuthorized(existing)) {
      filePath = existing;
      break;
    }
  }
  if (!filePath) return null;

  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch (_e) {
    return null;
  }
  if (!stat.isFile()) return null;
  return { item, sec, stat, filePath, mimeType: getMimeType(filePath) };
}

const MAX_SAFE_SPEED_KBPS = 1048576; // 1 GB/s upper safety bound

function clampSpeedKbps(rawValue) {
  const parsed = Number.parseInt(rawValue || '0', 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return 0;
  return Math.min(MAX_SAFE_SPEED_KBPS, parsed);
}

function resolveEffectiveSpeedLimit(sec, mode, item = null) {
  const isDownload = mode === 'download';
  // 1. Item-level override (highest priority)
  if (item) {
    const itemRate = clampSpeedKbps(isDownload ? item.download_speed_kbps : item.stream_speed_kbps);
    if (itemRate > 0) return { rateKbps: itemRate, source: 'item' };
  }
  // 2. Direct section speed limit
  if (sec) {
    const directRate = clampSpeedKbps(isDownload ? sec.download_speed_kbps : sec.view_speed_kbps);
    if (directRate > 0) return { rateKbps: directRate, source: 'section' };
    // 3. Inherit from nearest ancestor section when sub-section leaves speed at 0
    const visited = new Set([Number(sec.id)]);
    let parentId = sec.parent_id ? Number(sec.parent_id) : null;
    while (parentId && !visited.has(parentId) && visited.size < 25) {
      visited.add(parentId);
      const parentSec = db
        .prepare('SELECT id, parent_id, view_speed_kbps, download_speed_kbps FROM sections WHERE id = ?')
        .get(parentId);
      if (!parentSec) break;
      const parentRate = clampSpeedKbps(isDownload ? parentSec.download_speed_kbps : parentSec.view_speed_kbps);
      if (parentRate > 0) return { rateKbps: parentRate, source: 'parent_section' };
      parentId = parentSec.parent_id ? Number(parentSec.parent_id) : null;
    }
  }
  // 4. Global fallback limit (only when global speed limiting is enabled)
  if (getSetting(db, 'enable_speed_limit', '0') === '1') {
    const globalKey = isDownload ? 'global_download_speed_kbps' : 'global_view_speed_kbps';
    const globalRate = clampSpeedKbps(getSetting(db, globalKey, '0'));
    if (globalRate > 0) return { rateKbps: globalRate, source: 'global' };
  }
  return { rateKbps: 0, source: 'unlimited' };
}

function getEffectiveRateKbps(sec, mode, item = null) {
  return resolveEffectiveSpeedLimit(sec, mode, item).rateKbps;
}

function pipeWithOptionalThrottle(readStream, res, req, rateKbps) {
  serverRuntime.activeStreams += 1;
  let cleaned = false;
  let limiter = null;
  const isBenignNetErr = (err) => {
    const code = err && err.code;
    return code === 'ECONNRESET' || code === 'EPIPE' || code === 'ECONNABORTED' || code === 'ERR_STREAM_PREMATURE_CLOSE';
  };
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    serverRuntime.activeStreams = Math.max(0, serverRuntime.activeStreams - 1);
    try {
      if (limiter) {
        readStream.unpipe(limiter);
        limiter.unpipe(res);
      } else {
        readStream.unpipe(res);
      }
    } catch (_e) {}
    try { readStream.destroy(); } catch (_e) {}
    if (limiter) {
      try { limiter.destroy(); } catch (_e) {}
    }
  };
  // NOTE: Do NOT attach req.on('close', cleanup) unconditionally — in Node 18+/22+,
  // GET requests emit 'close' on IncomingMessage before the throttled response finishes.
  // res.on('close') + req.on('aborted') reliably detect client disconnects and seeks.
  req.on('aborted', cleanup);
  req.on('error', cleanup);
  res.on('close', cleanup);
  res.on('finish', cleanup);
  res.on('error', (err) => {
    cleanup();
    if (err && !isBenignNetErr(err)) {
      logger.warn('انقطاع غير متوقع أثناء بث/تنزيل ملف', { code: err.code || '', message: err.message || '' });
    }
  });
  readStream.on('error', (err) => {
    cleanup();
    if (err && !isBenignNetErr(err)) {
      if (!res.headersSent) res.status(500).end();
      else if (!res.writableEnded) res.end();
    }
  });

  if (rateKbps > 0) {
    limiter = new RateLimitStream(rateKbps);
    limiter.on('error', cleanup);
    readStream.pipe(limiter).pipe(res);
  } else {
    readStream.pipe(res);
  }
}

function hasExplicitDownloadQuery(req) {
  const q = (req && req.query) || {};
  const flags = [q.download, q.dl, q.attachment, q.save];
  return flags.some((val) => {
    const s = String(val ?? '').trim().toLowerCase();
    return s === '1' || s === 'true' || s === 'yes';
  });
}

function isBlockedStreamDownloadAttempt(req) {
  if (hasExplicitDownloadQuery(req)) return true;
  const headers = (req && req.headers) || {};
  const dest = String(headers['sec-fetch-dest'] || '').trim().toLowerCase();
  const mode = String(headers['sec-fetch-mode'] || '').trim().toLowerCase();
  const userNav = String(headers['sec-fetch-user'] || '').trim();
  const dlIntent = String(headers['x-download-intent'] || '').trim().toLowerCase();
  const accept = String(headers.accept || '').trim().toLowerCase();
  const hasRange = Boolean(headers.range);

  if (dlIntent === 'attachment' || dlIntent === 'download') return true;
  if (dest === 'document' || mode === 'navigate' || userNav === '?1') return true;
  // Block full-file browser fetch/XHR/Save-As grabs while keeping normal <video>/<audio> streaming intact
  if (dest && dest !== 'video' && dest !== 'audio' && dest !== 'image' && !hasRange) return true;
  if (accept.includes('application/octet-stream') && !hasRange && dest !== 'video' && dest !== 'audio') return true;
  return false;
}

function sendDownloadBlockedResponse(res, dlPolicy) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Download-Policy', 'blocked');
  res.setHeader('X-Download-Allowed', '0');
  return res.status(dlPolicy.httpStatus).json({
    error: dlPolicy.code || 'DOWNLOADS_DISABLED',
    message: dlPolicy.reason,
    downloadBlockedCode: dlPolicy.code,
    badgeText: dlPolicy.badgeText,
    pausedUntil: dlPolicy.pausedUntil
  });
}

function handleItemStream(req, res, videoIndex = null) {
  const id = Number.parseInt(req.params.id, 10);
  if (!Number.isFinite(id)) return res.status(400).send('Invalid ID');
  const resolved = resolveStreamItem(id, videoIndex);
  if (!resolved) return res.status(404).send('File not found');
  if (!isSectionAllowedForUser(getOptionalAuthUser(req), resolved.sec)) {
    return res.status(403).json({ error: 'FORBIDDEN_SECTION', message: 'ليست لديك صلاحية الوصول إلى هذا القسم.' });
  }

  const { item, sec, stat, filePath, mimeType } = resolved;
  const dlPolicy = resolveEffectiveDownloadPolicy(db, sec);
  if (!dlPolicy.allowed && isBlockedStreamDownloadAttempt(req)) {
    return sendDownloadBlockedResponse(res, dlPolicy);
  }

  const totalSize = stat.size;
  // Always derive Content-Type strictly from the actual file extension on disk (never force MKV/HEVC to an incorrect MIME type)
  const extMime = getMimeType(filePath);
  const contentType = extMime && extMime !== 'application/octet-stream' ? extMime : (mimeType || 'application/octet-stream');
  const videoCompat = inspectVideoCompatibility(filePath);
  const speedInfo = resolveEffectiveSpeedLimit(sec, 'view', item);
  const rateKbps = speedInfo.rateKbps;
  const readHwm = rateKbps > 0 ? Math.min(64 * 1024, Math.max(8 * 1024, rateKbps * 1024)) : 64 * 1024;
  const etag = buildStrongFileEtag(stat);
  const lastModified = new Date(stat.mtimeMs).toUTCString();

  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Content-Type', contentType);
  // Always enforce inline disposition on stream endpoints (never attachment)
  res.setHeader('Content-Disposition', buildSafeContentDisposition('inline', filePath));
  res.setHeader('ETag', etag);
  res.setHeader('Last-Modified', lastModified);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Media-Ext', videoCompat.ext || path.extname(filePath || '').toLowerCase());
  res.setHeader('X-Video-Codec', videoCompat.videoCodec || 'unknown');
  res.setHeader('X-Browser-Compatible', videoCompat.browserCompatible ? '1' : '0');
  res.setHeader('X-Download-Policy', dlPolicy.allowed ? 'allowed' : 'blocked');
  res.setHeader('X-Download-Allowed', dlPolicy.allowed ? '1' : '0');
  res.setHeader('X-Speed-Limit-Kbps', String(rateKbps));
  res.setHeader('X-Speed-Limit-Mode', 'stream');
  res.setHeader('X-Speed-Limit-Source', speedInfo.source);
  res.setHeader('Cache-Control', dlPolicy.allowed ? 'no-cache' : 'no-store');

  const rangeHeader = req.headers.range;
  const useRange = Boolean(rangeHeader) && evaluateIfRange(req.headers['if-range'], etag, lastModified);
  if (useRange) {
    const parsed = parseSingleByteRange(rangeHeader, totalSize);
    if (!parsed.ok) {
      res.setHeader('Content-Range', `bytes */${totalSize}`);
      return res.status(416).end();
    }
    res.status(206);
    res.setHeader('Content-Range', `bytes ${parsed.start}-${parsed.end}/${totalSize}`);
    res.setHeader('Content-Length', parsed.chunkLength);
    if (req.method === 'HEAD') return res.end();
    try {
      return pipeWithOptionalThrottle(
        fs.createReadStream(filePath, { start: parsed.start, end: parsed.end, highWaterMark: readHwm }),
        res,
        req,
        rateKbps
      );
    } catch (_streamErr) {
      if (!res.headersSent) return res.status(404).end();
      return res.end();
    }
  }

  res.status(200);
  res.setHeader('Content-Length', totalSize);
  if (req.method === 'HEAD' || totalSize === 0) return res.end();
  try {
    return pipeWithOptionalThrottle(
      fs.createReadStream(filePath, { highWaterMark: readHwm }),
      res,
      req,
      rateKbps
    );
  } catch (_streamErr) {
    if (!res.headersSent) return res.status(404).end();
    return res.end();
  }
}

function handleItemDownload(req, res, videoIndex = null) {
  const id = Number.parseInt(req.params.id, 10);
  if (!Number.isFinite(id)) return res.status(400).json({ error: 'INVALID_ID', message: 'معرّف الملف غير صالح.' });
  const resolved = resolveStreamItem(id, videoIndex);
  if (!resolved) return res.status(404).json({ error: 'FILE_NOT_FOUND', message: 'الملف غير موجود أو غير مصرح بالوصول إليه.' });
  const authUser = getOptionalAuthUser(req);
  if (!isSectionAllowedForUser(authUser, resolved.sec)) {
    return res.status(403).json({ error: 'FORBIDDEN_SECTION', message: 'ليست لديك صلاحية الوصول إلى هذا القسم.' });
  }

  const { item, sec, stat, filePath, mimeType } = resolved;
  const dlPolicy = resolveEffectiveDownloadPolicy(db, sec);
  if (!dlPolicy.allowed) {
    res.setHeader('Cache-Control', 'no-store');
    return res.status(dlPolicy.httpStatus).json({
      error: dlPolicy.code || 'DOWNLOADS_DISABLED',
      message: dlPolicy.reason,
      downloadBlockedCode: dlPolicy.code,
      badgeText: dlPolicy.badgeText,
      pausedUntil: dlPolicy.pausedUntil
    });
  }

  // Enforce allowed download file types (allowlist + hard-blocked security extensions)
  const dlPerm = evaluateDownloadPermission(filePath, getAllowedDownloadExtensionsSetting());
  if (!dlPerm.allowed) {
    logger.security('تم منع تنزيل ملف بامتداد غير مسموح به', {
      ip: extractClientIp(req),
      itemId: id,
      ext: dlPerm.ext,
      fileName: path.basename(filePath)
    });
    return res.status(403).json({
      error: 'FILE_TYPE_NOT_ALLOWED',
      extension: dlPerm.ext,
      message: dlPerm.reason
    });
  }

  const fileName = path.basename(filePath);
  const asciiFallback = fileName.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_') || `file${path.extname(filePath) || ''}`;
  const speedInfo = resolveEffectiveSpeedLimit(sec, 'download', item);
  const rateKbps = speedInfo.rateKbps;
  const readHwm = rateKbps > 0 ? Math.min(64 * 1024, Math.max(8 * 1024, rateKbps * 1024)) : 64 * 1024;
  const totalSize = stat.size;
  const etag = buildStrongFileEtag(stat);
  const lastModified = new Date(stat.mtimeMs).toUTCString();

  res.setHeader('Content-Type', mimeType || getMimeType(filePath));
  res.setHeader('Content-Disposition', `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(fileName)}`);
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('ETag', etag);
  res.setHeader('Last-Modified', lastModified);
  res.setHeader('X-File-Size', String(totalSize));
  res.setHeader('X-Supports-Resume', 'true');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Speed-Limit-Kbps', String(rateKbps));
  res.setHeader('X-Speed-Limit-Mode', 'download');
  res.setHeader('X-Speed-Limit-Source', speedInfo.source);
  res.setHeader('Cache-Control', 'no-store');

  if (req.method === 'GET' && !req.headers.range) {
    try {
      const ownerKey = resolveClientDeviceId(req, res, false);
      db.prepare('UPDATE library_items SET views = views + 1 WHERE id = ?').run(id);
      invalidateQueryCache('agg_views');
      logWatchEvent(db, {
        itemId: item.id,
        sectionId: item.section_id,
        itemTitle: String(item.custom_title || '').trim() || item.title,
        mediaType: item.item_type,
        actionType: 'download',
        clientIp: extractClientIp(req),
        ownerKey
      });
    } catch (_e) { /* ignore */ }
  }

  // RFC 7233 / RFC 9110 resumable download with If-Range integrity check
  const rangeHeader = req.headers.range;
  const canHonorRange = Boolean(rangeHeader) && evaluateIfRange(req.headers['if-range'], etag, lastModified);
  if (canHonorRange) {
    const parsed = parseSingleByteRange(rangeHeader, totalSize);
    if (!parsed.ok) {
      res.setHeader('Content-Range', `bytes */${totalSize}`);
      return res.status(416).end();
    }
    res.status(206);
    res.setHeader('Content-Range', `bytes ${parsed.start}-${parsed.end}/${totalSize}`);
    res.setHeader('Content-Length', parsed.chunkLength);
    if (req.method === 'HEAD') return res.end();
    return pipeWithOptionalThrottle(
      fs.createReadStream(filePath, { start: parsed.start, end: parsed.end, highWaterMark: readHwm }),
      res,
      req,
      rateKbps
    );
  }

  res.status(200);
  res.setHeader('Content-Length', totalSize);
  if (req.method === 'HEAD') return res.end();
  return pipeWithOptionalThrottle(
    fs.createReadStream(filePath, { highWaterMark: readHwm }),
    res,
    req,
    rateKbps
  );
}

// Inline media & documents endpoint (Images, Video, Audio, PDF, Text) with HTTP Range & Image Caching
function handleItemMediaInline(req, res) {
  const id = Number.parseInt(req.params.id, 10);
  if (!Number.isFinite(id)) return res.status(400).json({ error: 'معرّف الملف غير صالح.' });
  const resolved = resolveStreamItem(id);
  if (!resolved) return res.status(404).json({ error: 'الملف غير موجود أو غير مصرح بالوصول إليه.' });
  const authUser = getOptionalAuthUser(req);
  if (!isSectionAllowedForUser(authUser, resolved.sec)) {
    return res.status(403).json({ error: 'FORBIDDEN_SECTION', message: 'ليست لديك صلاحية الوصول إلى هذا القسم.' });
  }

  const dlPolicy = resolveEffectiveDownloadPolicy(db, resolved.sec);
  if (!dlPolicy.allowed && isBlockedStreamDownloadAttempt(req)) {
    return sendDownloadBlockedResponse(res, dlPolicy);
  }

  const preview = getFilePreviewInfo(resolved.filePath, resolved.item.item_type);
  if (preview.previewType === 'image' && !req.headers.range) {
    const isRestricted = Boolean(authUser && Array.isArray(authUser.allowedSectionIds) && authUser.allowedSectionIds.length > 0);
    return streamCachedImageFile(req, res, {
      filePath: resolved.filePath,
      isRestricted,
      variant: req.query.variant || 'full'
    });
  }

  // Prevent active script execution if someone previews an HTML/SVG file inline
  const extLower = path.extname(resolved.filePath).toLowerCase();
  if (extLower === '.html' || extLower === '.htm' || extLower === '.svg' || extLower === '.xml') {
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
  }

  const fileName = path.basename(resolved.filePath);
  const asciiFallback = fileName.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_') || `file${path.extname(resolved.filePath) || ''}`;
  res.setHeader('Content-Disposition', `inline; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(fileName)}`);
  return handleItemStream(req, res);
}

// Phase 10: File metadata endpoint (exact size before download, resume support, allowlist status, dimensions)
function handleItemFileInfo(req, res) {
  const id = Number.parseInt(req.params.id, 10);
  if (!Number.isFinite(id)) return res.status(400).json({ error: 'INVALID_ID', message: 'معرّف الملف غير صالح.' });
  const videoIdx = req.query.videoIndex !== undefined ? Number.parseInt(req.query.videoIndex, 10) : null;
  const resolved = resolveStreamItem(id, Number.isInteger(videoIdx) ? videoIdx : null);
  if (!resolved) return res.status(404).json({ error: 'FILE_NOT_FOUND', message: 'الملف غير موجود أو غير مصرح بالوصول إليه.' });
  const authUser = getOptionalAuthUser(req);
  if (!isSectionAllowedForUser(authUser, resolved.sec)) {
    return res.status(403).json({ error: 'FORBIDDEN_SECTION', message: 'ليست لديك صلاحية الوصول إلى هذا القسم.' });
  }

  const { item, sec, stat, filePath, mimeType } = resolved;
  const dlPolicy = resolveEffectiveDownloadPolicy(db, sec);
  const dlPerm = evaluateDownloadPermission(filePath, getAllowedDownloadExtensionsSetting());
  const downloadAllowed = dlPolicy.allowed && dlPerm.allowed;
  const downloadBlockedCode = !dlPolicy.allowed
    ? dlPolicy.code
    : (dlPerm.allowed ? '' : 'FILE_TYPE_NOT_ALLOWED');
  const downloadBlockedReason = !dlPolicy.allowed
    ? dlPolicy.reason
    : (dlPerm.allowed ? '' : dlPerm.reason);
  const downloadBadgeText = !dlPolicy.allowed
    ? dlPolicy.badgeText
    : (dlPerm.allowed ? '' : dlPerm.reason);

  const previewInfo = getFilePreviewInfo(filePath, item.item_type);
  const etag = buildStrongFileEtag(stat);
  const lastModified = new Date(stat.mtimeMs).toUTCString();
  const imageMeta = previewInfo.previewType === 'image' ? getCachedImageMeta(filePath, stat) : null;
  const fileName = path.basename(filePath);
  const imageBust = encodeURIComponent(`${Math.floor(stat.mtimeMs)}_${stat.size}`);

  res.setHeader('X-File-Size', String(stat.size));
  res.setHeader('ETag', etag);
  res.setHeader('Last-Modified', lastModified);
  res.setHeader('Accept-Ranges', 'bytes');
  if (req.method === 'HEAD') return res.status(200).end();

  return res.json({
    id: item.id,
    title: String(item.custom_title || '').trim() || item.title,
    fileName,
    extension: dlPerm.ext || path.extname(filePath).toLowerCase(),
    mimeType,
    fileSize: stat.size,
    fileSizeFormatted: formatFileSize(stat.size),
    etag,
    lastModified,
    supportsResume: true,
    downloadAllowed,
    downloadBlockedCode,
    downloadBlockedReason,
    downloadBadgeText,
    downloadPausedUntil: !dlPolicy.allowed ? dlPolicy.pausedUntil : null,
    downloadUrl: downloadAllowed
      ? (Number.isInteger(videoIdx) ? `/api/movie/${item.id}/video/${videoIdx}?download=1` : `/download/item/${item.id}`)
      : null,
    mediaUrl: `/media/item/${item.id}`,
    mobileImageUrl: previewInfo.previewType === 'image' ? `/api/image/${item.id}?variant=mobile&v=${imageBust}` : null,
    fullImageUrl: previewInfo.previewType === 'image' ? `/api/image/${item.id}?variant=full&v=${imageBust}` : null,
    previewType: previewInfo.previewType,
    previewSupported: previewInfo.supported,
    imageDimensions: imageMeta ? imageMeta.dimensions : null,
    imageCacheStats: getImageCacheStats()
  });
}

// Phase 10: Safe inline file preview endpoint (capped 128KB text streaming, PDF/Image/Audio/Video descriptors)
async function handleItemFilePreview(req, res) {
  const id = Number.parseInt(req.params.id, 10);
  if (!Number.isFinite(id)) return res.status(400).json({ error: 'INVALID_ID', message: 'معرّف الملف غير صالح.' });
  const resolved = resolveStreamItem(id);
  if (!resolved) return res.status(404).json({ error: 'FILE_NOT_FOUND', message: 'الملف غير موجود أو غير مصرح بالوصول إليه.' });
  const authUser = getOptionalAuthUser(req);
  if (!isSectionAllowedForUser(authUser, resolved.sec)) {
    return res.status(403).json({ error: 'FORBIDDEN_SECTION', message: 'ليست لديك صلاحية الوصول إلى هذا القسم.' });
  }

  const { item, sec, stat, filePath, mimeType } = resolved;
  const previewInfo = getFilePreviewInfo(filePath, item.item_type);
  const dlPolicy = resolveEffectiveDownloadPolicy(db, sec);
  const dlPerm = evaluateDownloadPermission(filePath, getAllowedDownloadExtensionsSetting());
  const downloadAllowed = dlPolicy.allowed && dlPerm.allowed;
  const fileName = path.basename(filePath);
  const basePayload = {
    id: item.id,
    title: String(item.custom_title || '').trim() || item.title,
    fileName,
    extension: previewInfo.ext,
    mimeType,
    fileSize: stat.size,
    fileSizeFormatted: formatFileSize(stat.size),
    previewType: previewInfo.previewType,
    previewSupported: previewInfo.supported,
    supportsResume: true,
    downloadAllowed,
    downloadBlockedCode: downloadAllowed ? '' : (!dlPolicy.allowed ? dlPolicy.code : 'FILE_TYPE_NOT_ALLOWED'),
    downloadBlockedReason: downloadAllowed ? '' : (!dlPolicy.allowed ? dlPolicy.reason : dlPerm.reason),
    downloadBadgeText: downloadAllowed ? '' : (!dlPolicy.allowed ? dlPolicy.badgeText : dlPerm.reason),
    downloadPausedUntil: !dlPolicy.allowed ? dlPolicy.pausedUntil : null,
    downloadUrl: downloadAllowed ? `/download/item/${item.id}` : null
  };

  if (previewInfo.previewType === 'text') {
    try {
      const textPreview = await readTextPreviewStreamSafe(filePath, 131072);
      if (textPreview.binaryDetected) {
        return res.json({ ...basePayload, previewType: 'none', previewSupported: false });
      }
      return res.json({
        ...basePayload,
        text: textPreview.text,
        truncated: textPreview.truncated,
        previewBytes: textPreview.previewBytes,
        totalBytes: textPreview.totalBytes
      });
    } catch (err) {
      logger.error('تعذر قراءة معاينة الملف النصي', err, { itemId: id });
      return res.status(500).json({ error: 'PREVIEW_FAILED', message: 'تعذر تحميل معاينة الملف.' });
    }
  }

  if (previewInfo.previewType === 'image') {
    const meta = getCachedImageMeta(filePath, stat);
    const bust = encodeURIComponent(`${Math.floor(stat.mtimeMs)}_${stat.size}`);
    return res.json({
      ...basePayload,
      mobileUrl: `/api/image/${item.id}?variant=mobile&v=${bust}`,
      fullUrl: `/api/image/${item.id}?variant=full&v=${bust}`,
      dimensions: meta.dimensions
    });
  }

  if (previewInfo.previewType === 'pdf') {
    return res.json({
      ...basePayload,
      embedUrl: `/media/item/${item.id}`
    });
  }

  if (previewInfo.previewType === 'audio' || previewInfo.previewType === 'video') {
    return res.json({
      ...basePayload,
      streamUrl: `/stream/item/${item.id}`
    });
  }

  return res.json(basePayload);
}

function handleMovieVideoByIndex(req, res) {
  const idx = Number.parseInt(req.params.index, 10);
  if (!Number.isInteger(idx) || idx < 0) return res.status(400).send('Invalid video index');
  if (hasExplicitDownloadQuery(req)) {
    return handleItemDownload(req, res, idx);
  }
  return handleItemStream(req, res, idx);
}

app.get('/stream/item/:id', (req, res) => handleItemStream(req, res));
app.head('/stream/item/:id', (req, res) => handleItemStream(req, res));
app.get('/api/stream/:id', (req, res) => handleItemStream(req, res));
app.head('/api/stream/:id', (req, res) => handleItemStream(req, res));
app.get('/media/item/:id', handleItemMediaInline);
app.head('/media/item/:id', handleItemMediaInline);
app.get('/api/media/:id', handleItemMediaInline);
app.head('/api/media/:id', handleItemMediaInline);
app.get('/download/item/:id', (req, res) => handleItemDownload(req, res));
app.head('/download/item/:id', (req, res) => handleItemDownload(req, res));
app.get('/api/download/:id', (req, res) => handleItemDownload(req, res));
app.head('/api/download/:id', (req, res) => handleItemDownload(req, res));
app.get('/api/file/:id/info', handleItemFileInfo);
app.head('/api/file/:id/info', handleItemFileInfo);
app.get('/api/file/:id/preview', handleItemFilePreview);

// Movie Multi-Asset Endpoints (Multiple Videos, Subtitles -> WebVTT/Raw, Cover Images)
app.get('/api/movie/:id/video/:index', handleMovieVideoByIndex);
app.head('/api/movie/:id/video/:index', handleMovieVideoByIndex);

app.get('/api/movie/:id/subtitle/:index', (req, res) => {
  const id = Number.parseInt(req.params.id, 10);
  const idx = Number.parseInt(req.params.index, 10);
  if (!Number.isInteger(id) || !Number.isInteger(idx) || idx < 0) {
    return res.status(400).json({ error: 'معرّف الترجمة غير صالح.' });
  }
  const item = db.prepare("SELECT * FROM library_items WHERE id = ? AND item_type IN ('movie', 'video') AND is_hidden = 0").get(id);
  if (!item) return res.status(404).json({ error: 'الفيلم غير موجود.' });
  const sec = db.prepare('SELECT * FROM sections WHERE id = ?').get(item.section_id);
  if (!sec || isSectionEffectivelyHidden(sec)) return res.status(404).json({ error: 'القسم غير متاح.' });
  if (!isSectionAllowedForUser(getOptionalAuthUser(req), sec)) {
    return res.status(403).json({ error: 'FORBIDDEN_SECTION', message: 'ليست لديك صلاحية الوصول إلى هذا القسم.' });
  }

  const subList = item.item_type === 'movie'
    ? parseMovieAssetsJson(item.media_assets_json).subtitles
    : discoverSiblingSubtitlesForVideo(item);
  const sub = subList[idx];
  if (!sub || !sub.path || !isDiskPathAuthorized(sub.path) || !fs.existsSync(sub.path)) {
    return res.status(404).json({ error: 'ملف الترجمة غير موجود أو غير مصرح به.' });
  }

  try {
    const st = fs.statSync(sub.path);
    if (!st.isFile() || st.size > 10 * 1024 * 1024) {
      return res.status(400).json({ error: 'ملف الترجمة غير صالح أو يتجاوز الحجم المسموح.' });
    }
    if (req.query.raw === '1') {
      const fileName = path.basename(sub.path);
      const asciiFallback = fileName.replace(/[^\x20-\x7E]/g, '_') || `subtitle${sub.ext || '.srt'}`;
      res.setHeader('Content-Type', getMimeType(sub.path));
      res.setHeader('Content-Disposition', `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(fileName)}`);
      return res.sendFile(sub.path);
    }
    const rawBuf = fs.readFileSync(sub.path);
    const vtt = convertSubtitleBufferToVtt(rawBuf, sub.ext || path.extname(sub.path));
    res.setHeader('Content-Type', 'text/vtt; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    return res.send(vtt);
  } catch (err) {
    logger.error('تعذر قراءة ملف الترجمة', err, { itemId: id, subPath: sub.path });
    return res.status(500).json({ error: 'تعذر قراءة ملف الترجمة.' });
  }
});

app.get('/api/movie/:id/image/:index', (req, res) => {
  const id = Number.parseInt(req.params.id, 10);
  const idx = Number.parseInt(req.params.index, 10);
  if (!Number.isInteger(id) || !Number.isInteger(idx) || idx < 0) return res.status(400).end();
  const item = db.prepare("SELECT * FROM library_items WHERE id = ? AND item_type = 'movie' AND is_hidden = 0").get(id);
  if (!item) return res.status(404).end();
  const sec = db.prepare('SELECT * FROM sections WHERE id = ?').get(item.section_id);
  if (!sec || isSectionEffectivelyHidden(sec)) return res.status(404).end();
  const authUser = getOptionalAuthUser(req);
  if (!isSectionAllowedForUser(authUser, sec)) return res.status(403).end();

  const assets = parseMovieAssetsJson(item.media_assets_json);
  const img = assets.images[idx];
  if (!img || !img.path || !isDiskPathAuthorized(img.path) || !fs.existsSync(img.path)) {
    return res.status(404).end();
  }
  const isRestricted = Boolean(authUser && Array.isArray(authUser.allowedSectionIds) && authUser.allowedSectionIds.length > 0);
  return streamCachedImageFile(req, res, { filePath: img.path, isRestricted, variant: req.query.variant || 'full' });
});

// Live TV Public (short-TTL cached, auto-invalidated on admin/view mutations)
app.get('/api/live', (_req, res) => {
  const channels = getCachedQuery('public_live_channels', () => {
    const rows = db.prepare('SELECT * FROM live_channels WHERE is_active = 1 ORDER BY id DESC').all();
    return rows.map((ch) => ({
      id: ch.id,
      name: ch.name,
      category: ch.category,
      streamUrl: ch.stream_url,
      posterUrl: ch.poster_path ? `/uploads/posters/${encodeURIComponent(path.basename(ch.poster_path))}` : '',
      description: ch.description,
      views: Number(ch.views || 0)
    }));
  }, 15000);
  res.json({ channels });
});

app.post('/api/live/:id/view', (req, res) => {
  const id = Number.parseInt(req.params.id, 10);
  if (!Number.isFinite(id)) return res.status(400).end();
  db.prepare('UPDATE live_channels SET views = views + 1 WHERE id = ?').run(id);
  const row = db.prepare('SELECT id, name, views FROM live_channels WHERE id = ?').get(id);
  if (row) {
    logWatchEvent(db, {
      itemTitle: row.name,
      mediaType: 'live',
      actionType: 'stream',
      clientIp: extractClientIp(req)
    });
  }
  res.json({ id, views: Number(row?.views || 0) });
});

// Subscriber Requests, Reports & Messages (protected by per-IP flood limiter)
app.post('/api/public/requests', (req, res) => {
  const rl = checkPublicWriteRateLimit(extractClientIp(req));
  if (!rl.allowed) {
    return res.status(429).json({ error: `تم تجاوز الحد المسموح للإرسال. يرجى الانتظار ${rl.retrySec} ثانية.` });
  }
  const requesterName = String(req.body?.requesterName || 'مشترك').trim().slice(0, 60) || 'مشترك';
  const itemTitle = String(req.body?.itemTitle || '').trim().slice(0, 140);
  const sectionName = String(req.body?.sectionName || '').trim().slice(0, 80);
  const notes = String(req.body?.notes || '').trim().slice(0, 500);
  if (!itemTitle) return res.status(400).json({ error: 'يرجى كتابة اسم الفيلم أو المسلسل أو البرنامج المطلوب.' });

  db.prepare(`
    INSERT INTO subscriber_requests (requester_name, item_title, section_name, notes)
    VALUES (?, ?, ?, ?)
  `).run(requesterName, itemTitle, sectionName, notes);
  logActivity(db, requesterName, 'طلب محتوى جديد', itemTitle);
  res.status(201).json({ ok: true });
});

app.post('/api/public/reports', (req, res) => {
  const rl = checkPublicWriteRateLimit(extractClientIp(req));
  if (!rl.allowed) {
    return res.status(429).json({ error: `تم تجاوز الحد المسموح للإرسال. يرجى الانتظار ${rl.retrySec} ثانية.` });
  }
  const itemId = req.body?.itemId ? Number.parseInt(req.body.itemId, 10) : null;
  const itemTitle = String(req.body?.itemTitle || '').trim().slice(0, 140);
  const reason = String(req.body?.reason || '').trim().slice(0, 120);
  const details = String(req.body?.details || '').trim().slice(0, 500);
  if (!reason) return res.status(400).json({ error: 'يرجى تحديد سبب التبليغ.' });

  db.prepare(`
    INSERT INTO subscriber_reports (item_id, item_title, reason, details)
    VALUES (?, ?, ?, ?)
  `).run(Number.isFinite(itemId) ? itemId : null, itemTitle, reason, details);
  logActivity(db, 'مشترك', 'تبليغ عن عطل', `${itemTitle}: ${reason}`, 'warn');
  res.status(201).json({ ok: true });
});

app.post('/api/public/messages', (req, res) => {
  const rl = checkPublicWriteRateLimit(extractClientIp(req));
  if (!rl.allowed) {
    return res.status(429).json({ error: `تم تجاوز الحد المسموح للإرسال. يرجى الانتظار ${rl.retrySec} ثانية.` });
  }
  const senderName = String(req.body?.senderName || 'مشترك').trim().slice(0, 60) || 'مشترك';
  const subject = String(req.body?.subject || 'رسالة من مشترك').trim().slice(0, 120);
  const body = String(req.body?.body || '').trim().slice(0, 1000);
  if (!body) return res.status(400).json({ error: 'يرجى كتابة نص الرسالة.' });

  db.prepare('INSERT INTO subscriber_messages (sender_name, subject, body) VALUES (?, ?, ?)').run(senderName, subject, body);
  logActivity(db, senderName, 'رسالة جديدة', subject);
  res.status(201).json({ ok: true });
});

// ============================================================================
// 9B. Public User Auth, Profile, Preferences, Sessions & Self-Service APIs
// ============================================================================
function serializeSafeUserRow(row, sessionId = '') {
  if (!row) return null;
  const permissions = getRolePermissions(row.role, row.permissions_json);
  const avatarPath = String(row.avatar_path || '').trim();
  const obj = {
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
    sessionId: sessionId || ''
  };
  obj.canAccessAdmin = canAccessAdminPanel(obj);
  return obj;
}

function getRequestSessionMeta(req) {
  return {
    ipAddress: extractClientIp(req),
    userAgent: String(req.headers['user-agent'] || '').slice(0, 220)
  };
}

function handleSelfChangePassword(req, res, currentUser) {
  const clientIp = extractClientIp(req);
  const rateCheck = checkLoginRateLimit(clientIp);
  if (!rateCheck.allowed) {
    return res.status(429).json({
      error: `تم تجاوز عدد المحاولات المسموح بها. يرجى المحاولة بعد ${rateCheck.waitMin} دقيقة.`
    });
  }
  const currentPassword = String(req.body?.currentPassword || '');
  const newPassword = String(req.body?.newPassword || '').trim();
  if (!currentPassword || !newPassword) {
    return res.status(400).json({ error: 'يرجى إدخال كلمة المرور الحالية والجديدة.' });
  }
  if (newPassword.length < 6) {
    return res.status(400).json({ error: 'كلمة المرور الجديدة يجب أن تتكون من 6 أحرف على الأقل.' });
  }
  if (newPassword === currentPassword) {
    return res.status(400).json({ error: 'كلمة المرور الجديدة يجب أن تختلف عن الكلمة الحالية.' });
  }

  const row = db.prepare('SELECT * FROM admin_users WHERE id = ? AND is_active = 1').get(currentUser.id);
  if (!row || !verifyPassword(currentPassword, row.password_salt, row.password_hash)) {
    recordLoginFailure(clientIp);
    return res.status(401).json({ error: 'كلمة المرور الحالية غير صحيحة.' });
  }
  clearLoginFailures(clientIp);

  const { salt, hash } = hashPassword(newPassword);
  db.prepare('UPDATE admin_users SET password_salt = ?, password_hash = ? WHERE id = ?').run(salt, hash, row.id);
  // Invalidate all existing sessions across all devices, then issue a fresh session for this device
  db.prepare('DELETE FROM admin_sessions WHERE user_id = ?').run(row.id);

  const meta = getRequestSessionMeta(req);
  const freshToken = createAdminSession(db, row.id, true, meta);
  setSessionCookie(res, freshToken, true);

  logAuthEvent(db, {
    userId: row.id,
    username: row.username,
    displayName: row.display_name || row.username,
    role: row.role,
    eventType: 'password_changed',
    ipAddress: meta.ipAddress,
    userAgent: meta.userAgent,
    details: 'قام المستخدم بتغيير كلمة المرور وإنهاء الجلسات السابقة'
  });
  logActivity(db, row.username, 'تغيير كلمة المرور', 'تم تغيير كلمة المرور وتجديد الجلسة بأمان');

  return res.json({
    ok: true,
    token: freshToken,
    user: validateAdminSession(db, freshToken)
  });
}

app.get('/api/auth/me', (req, res) => {
  const user = getOptionalAuthUser(req);
  const count = db.prepare('SELECT COUNT(*) AS cnt FROM admin_users WHERE is_active = 1').get();
  res.json({
    authenticated: Boolean(user),
    hasAccounts: Boolean(count && count.cnt > 0),
    user: user || null
  });
});

app.post('/api/auth/login', (req, res) => {
  const meta = getRequestSessionMeta(req);
  const rateCheck = checkLoginRateLimit(meta.ipAddress);
  if (!rateCheck.allowed) {
    return res.status(429).json({
      error: `تم تجاوز عدد محاولات الدخول الفاشلة. يرجى المحاولة بعد ${rateCheck.waitMin} دقيقة.`
    });
  }

  const username = String(req.body?.username || '').trim().toLowerCase();
  const password = String(req.body?.password || '');
  const remember = req.body?.remember !== false;

  if (!username || !password) {
    return res.status(400).json({ error: 'يرجى إدخال اسم المستخدم وكلمة المرور.' });
  }

  const row = db.prepare('SELECT * FROM admin_users WHERE LOWER(username) = ?').get(username);
  if (!row || !verifyPassword(password, row.password_salt, row.password_hash)) {
    recordLoginFailure(meta.ipAddress);
    logAuthEvent(db, {
      userId: row ? Number(row.id) : null,
      username: username || 'unknown',
      displayName: row ? (row.display_name || row.username) : '',
      role: row ? row.role : '',
      eventType: 'login_failed',
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
      details: 'محاولة تسجيل دخول بكلمة مرور أو اسم مستخدم غير صحيح (المجلة)'
    });
    logActivity(db, username || 'unknown', 'محاولة دخول فاشلة', `فشل تسجيل الدخول في المجلة (${meta.ipAddress})`, 'warn');
    return res.status(401).json({ error: 'اسم المستخدم أو كلمة المرور غير صحيحة.' });
  }

  if (!row.is_active) {
    logAuthEvent(db, {
      userId: Number(row.id),
      username: row.username,
      displayName: row.display_name || row.username,
      role: row.role,
      eventType: 'login_blocked_disabled',
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
      details: 'محاولة دخول بحساب معطّل'
    });
    return res.status(403).json({ error: 'ACCOUNT_DISABLED', message: 'تم تعطيل هذا الحساب. يرجى مراجعة إدارة المجلة.' });
  }

  clearLoginFailures(meta.ipAddress);
  db.prepare("UPDATE admin_users SET last_login_at = datetime('now') WHERE id = ?").run(row.id);
  const token = createAdminSession(db, row.id, remember, meta);
  setSessionCookie(res, token, remember);

  const sessionUser = validateAdminSession(db, token) || serializeSafeUserRow(row);
  logAuthEvent(db, {
    userId: Number(row.id),
    username: row.username,
    displayName: row.display_name || row.username,
    role: row.role,
    eventType: 'login_success',
    ipAddress: meta.ipAddress,
    userAgent: meta.userAgent,
    details: 'تسجيل دخول ناجح إلى استراحة الكامل'
  });
  logActivity(db, row.username, 'تسجيل دخول', 'دخول ناجح إلى واجهة استراحة الكامل');

  return res.json({
    ok: true,
    token,
    user: sessionUser
  });
});

app.post('/api/auth/logout', (req, res) => {
  const { token, viaCookie } = extractTokenInfo(req);
  if (viaCookie && !isSameOriginMutation(req)) {
    return res.status(403).json({ error: 'CSRF_BLOCKED', message: 'تم رفض الطلب لحماية الجلسة.' });
  }
  const meta = getRequestSessionMeta(req);
  if (token) {
    const user = validateAdminSession(db, token);
    db.prepare('DELETE FROM admin_sessions WHERE token = ?').run(token);
    if (user) {
      logAuthEvent(db, {
        userId: user.id,
        username: user.username,
        displayName: user.displayName,
        role: user.role,
        eventType: 'logout',
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
        details: 'تسجيل خروج من استراحة الكامل'
      });
    }
  }
  clearSessionCookie(res);
  return res.json({ ok: true });
});

app.post('/api/auth/logout-all', requireAuthenticatedUser, (req, res) => {
  const meta = getRequestSessionMeta(req);
  db.prepare('DELETE FROM admin_sessions WHERE user_id = ?').run(req.authUser.id);
  clearSessionCookie(res);
  logAuthEvent(db, {
    userId: req.authUser.id,
    username: req.authUser.username,
    displayName: req.authUser.displayName,
    role: req.authUser.role,
    eventType: 'session_revoked',
    ipAddress: meta.ipAddress,
    userAgent: meta.userAgent,
    details: 'إنهاء جميع جلسات الحساب على كافة الأجهزة'
  });
  return res.json({ ok: true });
});

app.put('/api/auth/profile', requireAuthenticatedUser, (req, res) => {
  const existing = db.prepare('SELECT * FROM admin_users WHERE id = ?').get(req.authUser.id);
  if (!existing) return res.status(404).json({ error: 'الحساب غير موجود.' });

  const displayName = req.body?.displayName !== undefined
    ? (String(req.body.displayName).trim().slice(0, 80) || existing.display_name)
    : existing.display_name;

  let avatarPath = String(existing.avatar_path || '');
  if (req.body?.clearAvatar) {
    if (avatarPath) deleteAvatarFile(avatarPath);
    avatarPath = '';
  } else if (req.body?.avatarDataUrl) {
    try {
      const saved = saveBase64Avatar(req.body.avatarDataUrl, `u${existing.id}`);
      if (avatarPath) deleteAvatarFile(avatarPath);
      avatarPath = saved;
    } catch (err) {
      return res.status(400).json({ error: err.message });
    }
  }

  db.prepare('UPDATE admin_users SET display_name = ?, avatar_path = ? WHERE id = ?')
    .run(displayName, avatarPath, existing.id);

  logActivity(db, existing.username, 'تحديث الملف الشخصي', displayName);
  const updated = validateAdminSession(db, req.authToken);
  return res.json({ ok: true, user: updated });
});

app.put('/api/auth/preferences', requireAuthenticatedUser, (req, res) => {
  const existing = db.prepare('SELECT id, preferences_json FROM admin_users WHERE id = ?').get(req.authUser.id);
  if (!existing) return res.status(404).json({ error: 'الحساب غير موجود.' });

  const currentPrefs = parseUserPreferences(existing.preferences_json);
  const incoming = req.body?.preferences && typeof req.body.preferences === 'object'
    ? req.body.preferences
    : (req.body || {});
  const nextPrefs = sanitizeUserPreferences({ ...currentPrefs, ...incoming });

  db.prepare('UPDATE admin_users SET preferences_json = ? WHERE id = ?')
    .run(JSON.stringify(nextPrefs), existing.id);

  return res.json({ ok: true, preferences: nextPrefs });
});

app.post('/api/auth/change-password', requireAuthenticatedUser, (req, res) => {
  return handleSelfChangePassword(req, res, req.authUser);
});

app.get('/api/auth/sessions', requireAuthenticatedUser, (req, res) => {
  const rows = db.prepare(`
    SELECT session_id, remember, ip_address, user_agent, created_at_ms, last_active_at_ms, expires_at_ms, token
    FROM admin_sessions
    WHERE user_id = ? AND expires_at_ms > ?
    ORDER BY last_active_at_ms DESC, created_at_ms DESC
  `).all(req.authUser.id, Date.now());

  res.json({
    sessions: rows.map((r) => ({
      sessionId: r.session_id || '',
      isCurrent: r.token === req.authToken,
      remember: Boolean(r.remember),
      ipAddress: r.ip_address || '',
      userAgent: r.user_agent || '',
      createdAt: new Date(Number(r.created_at_ms || 0)).toISOString(),
      lastActiveAt: new Date(Number(r.last_active_at_ms || r.created_at_ms || 0)).toISOString(),
      expiresAt: new Date(Number(r.expires_at_ms || 0)).toISOString()
    }))
  });
});

app.delete('/api/auth/sessions/:sessionId', requireAuthenticatedUser, (req, res) => {
  const sessionId = String(req.params.sessionId || '').trim();
  if (!sessionId) return res.status(400).json({ error: 'معرّف الجلسة غير صالح.' });
  const target = db.prepare('SELECT token, session_id FROM admin_sessions WHERE session_id = ? AND user_id = ?')
    .get(sessionId, req.authUser.id);
  if (!target) return res.status(404).json({ error: 'الجلسة غير موجودة.' });

  db.prepare('DELETE FROM admin_sessions WHERE session_id = ? AND user_id = ?').run(sessionId, req.authUser.id);
  const wasCurrent = target.token === req.authToken;
  if (wasCurrent) clearSessionCookie(res);

  const meta = getRequestSessionMeta(req);
  logAuthEvent(db, {
    userId: req.authUser.id,
    username: req.authUser.username,
    displayName: req.authUser.displayName,
    role: req.authUser.role,
    eventType: 'session_revoked',
    ipAddress: meta.ipAddress,
    userAgent: meta.userAgent,
    details: `إنهاء جلسة (${sessionId})`
  });
  return res.json({ ok: true, wasCurrent });
});

app.get('/api/auth/my-logs', requireAuthenticatedUser, (req, res) => {
  const logs = db.prepare(`
    SELECT id, event_type, ip_address, user_agent, details, created_at
    FROM auth_logs
    WHERE user_id = ?
    ORDER BY id DESC
    LIMIT 40
  `).all(req.authUser.id);
  res.json({ logs });
});

// ============================================================================
// 10. Admin Auth APIs (Real Username + Password + Server-Verified Sessions)
// ============================================================================
app.get('/api/admin/auth/status', (req, res) => {
  const count = db.prepare('SELECT COUNT(*) AS cnt FROM admin_users WHERE is_active = 1').get();
  const configured = Boolean(count && count.cnt > 0);
  const user = configured ? validateAdminSession(db, extractToken(req)) : null;
  const canAdmin = Boolean(user && user.canAccessAdmin);
  res.json({
    configured,
    authenticated: canAdmin,
    adminDenied: Boolean(user && !canAdmin),
    signedInAs: user ? { username: user.username, displayName: user.displayName, role: user.role } : null,
    user: canAdmin ? user : null,
    version: getSetting(db, 'system_version', '2.1.0')
  });
});

app.post('/api/admin/auth/setup', (req, res) => {
  const count = db.prepare('SELECT COUNT(*) AS cnt FROM admin_users').get();
  if (count && count.cnt > 0) return res.status(409).json({ error: 'تم إعداد حساب المدير مسبقاً.' });

  const username = String(req.body?.username || '').trim().toLowerCase();
  const displayName = String(req.body?.displayName || 'المدير العام').trim();
  const password = String(req.body?.password || '').trim();
  const remember = req.body?.remember !== false;

  if (!/^[a-z0-9._-]{3,32}$/.test(username)) {
    return res.status(400).json({ error: 'اسم المستخدم يجب أن يتكون من 3 إلى 32 حرفاً إنجليزياً أو أرقاماً.' });
  }
  if (password.length < 4) {
    return res.status(400).json({ error: 'كلمة المرور يجب أن تتكون من 4 أحرف على الأقل.' });
  }

  const { salt, hash } = hashPassword(password);
  const inserted = db.prepare(`
    INSERT INTO admin_users (username, display_name, role, permissions_json, password_salt, password_hash, is_active, last_login_at)
    VALUES (?, ?, 'admin', ?, ?, ?, 1, datetime('now'))
  `).run(username, displayName, JSON.stringify(ROLE_PERMISSIONS.admin), salt, hash);

  const meta = getRequestSessionMeta(req);
  const token = createAdminSession(db, inserted.lastInsertRowid, remember, meta);
  setSessionCookie(res, token, remember);

  logAuthEvent(db, {
    userId: Number(inserted.lastInsertRowid),
    username,
    displayName,
    role: 'admin',
    eventType: 'admin_setup',
    ipAddress: meta.ipAddress,
    userAgent: meta.userAgent,
    details: 'إعداد حساب المدير العام الأول وتفعيل لوحة الإدارة'
  });
  logActivity(db, username, 'إعداد حساب المدير الأول', 'تم إنشاء حساب المدير وتفعيل لوحة الإدارة');

  res.status(201).json({
    ok: true,
    token,
    user: validateAdminSession(db, token) || {
      id: inserted.lastInsertRowid,
      username,
      displayName,
      avatarUrl: '',
      role: 'admin',
      permissions: ROLE_PERMISSIONS.admin,
      allowedSectionIds: [],
      canAccessAdmin: true
    }
  });
});

app.post('/api/admin/auth/login', (req, res) => {
  const meta = getRequestSessionMeta(req);
  const rateCheck = checkLoginRateLimit(meta.ipAddress);
  if (!rateCheck.allowed) {
    return res.status(429).json({
      error: `تم تجاوز عدد محاولات الدخول الفاشلة. يرجى المحاولة بعد ${rateCheck.waitMin} دقيقة.`
    });
  }

  const username = String(req.body?.username || '').trim().toLowerCase();
  const password = String(req.body?.password || '');
  const remember = req.body?.remember !== false;

  if (!username || !password) {
    return res.status(400).json({ error: 'يرجى إدخال اسم المستخدم وكلمة المرور.' });
  }

  const user = db.prepare('SELECT * FROM admin_users WHERE LOWER(username) = ?').get(username);
  if (!user || !verifyPassword(password, user.password_salt, user.password_hash)) {
    recordLoginFailure(meta.ipAddress);
    logAuthEvent(db, {
      userId: user ? Number(user.id) : null,
      username: username || 'unknown',
      displayName: user ? (user.display_name || user.username) : '',
      role: user ? user.role : '',
      eventType: 'login_failed',
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
      details: 'محاولة دخول فاشلة إلى لوحة الإدارة'
    });
    logActivity(db, username || 'unknown', 'محاولة دخول فاشلة', `اسم مستخدم أو كلمة مرور غير صحيحة (${meta.ipAddress})`, 'warn');
    return res.status(401).json({ error: 'اسم المستخدم أو كلمة المرور غير صحيحة.' });
  }

  if (!user.is_active) {
    logAuthEvent(db, {
      userId: Number(user.id),
      username: user.username,
      displayName: user.display_name || user.username,
      role: user.role,
      eventType: 'login_blocked_disabled',
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
      details: 'محاولة دخول إلى لوحة الإدارة بحساب معطّل'
    });
    return res.status(403).json({ error: 'ACCOUNT_DISABLED', message: 'تم تعطيل هذا الحساب. لا يمكن تسجيل الدخول.' });
  }

  const candidateUser = serializeSafeUserRow(user);
  if (!canAccessAdminPanel(candidateUser)) {
    logAuthEvent(db, {
      userId: Number(user.id),
      username: user.username,
      displayName: user.display_name || user.username,
      role: user.role,
      eventType: 'login_blocked_admin',
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
      details: 'منع مستخدم عادي من الدخول إلى لوحة الإدارة'
    });
    logActivity(db, user.username, 'منع دخول لوحة الإدارة', `حساب بصلاحية (${user.role}) حاول الدخول إلى لوحة الإدارة`, 'warn');
    return res.status(403).json({
      error: 'ADMIN_ACCESS_DENIED',
      message: 'هذا الحساب لا يملك صلاحية الدخول إلى لوحة الإدارة. يرجى استخدام تسجيل الدخول من صفحة المجلة.'
    });
  }

  clearLoginFailures(meta.ipAddress);
  db.prepare("UPDATE admin_users SET last_login_at = datetime('now') WHERE id = ?").run(user.id);
  const token = createAdminSession(db, user.id, remember, meta);
  setSessionCookie(res, token, remember);

  logAuthEvent(db, {
    userId: Number(user.id),
    username: user.username,
    displayName: user.display_name || user.username,
    role: user.role,
    eventType: 'login_success',
    ipAddress: meta.ipAddress,
    userAgent: meta.userAgent,
    details: 'دخول ناجح إلى لوحة إدارة استراحة الكامل'
  });
  logActivity(db, user.username, 'تسجيل دخول', 'دخول ناجح إلى لوحة إدارة استراحة الكامل');
  res.json({
    ok: true,
    token,
    user: validateAdminSession(db, token) || candidateUser
  });
});

app.post('/api/admin/auth/logout', (req, res) => {
  const { token, viaCookie } = extractTokenInfo(req);
  if (viaCookie && !isSameOriginMutation(req)) {
    return res.status(403).json({ error: 'CSRF_BLOCKED', message: 'تم رفض الطلب لحماية الجلسة.' });
  }
  const meta = getRequestSessionMeta(req);
  if (token) {
    const user = validateAdminSession(db, token);
    db.prepare('DELETE FROM admin_sessions WHERE token = ?').run(token);
    if (user) {
      logAuthEvent(db, {
        userId: user.id,
        username: user.username,
        displayName: user.displayName,
        role: user.role,
        eventType: 'logout',
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
        details: 'تسجيل خروج من لوحة الإدارة'
      });
    }
  }
  clearSessionCookie(res);
  res.json({ ok: true });
});

app.post('/api/admin/auth/change-password', requireAdminAuth, (req, res) => {
  return handleSelfChangePassword(req, res, req.adminUser);
});

app.post('/api/admin/auth/logout-all', requireAdminAuth, requirePermission('users'), (req, res) => {
  const meta = getRequestSessionMeta(req);
  db.prepare('DELETE FROM admin_sessions').run();
  clearSessionCookie(res);
  logAuthEvent(db, {
    userId: req.adminUser.id,
    username: req.adminUser.username,
    displayName: req.adminUser.displayName,
    role: req.adminUser.role,
    eventType: 'session_revoked',
    ipAddress: meta.ipAddress,
    userAgent: meta.userAgent,
    details: 'إنهاء جميع الجلسات النشطة في النظام'
  });
  logActivity(db, req.adminUser.username, 'إنهاء جميع الجلسات', 'تم تسجيل خروج جميع الأجهزة المتصلة بالنظام', 'warn');
  res.json({ ok: true });
});

// ============================================================================
// 11. Admin Dashboard, Settings, Server Control, Filesystem & DB APIs
// ============================================================================
app.get('/api/admin/dashboard', requireAdminAuth, (_req, res) => {
  const lanAddresses = getLanAddresses();
  const serverHost = getConfiguredHost();
  const primaryLanUrl = getPrimaryServerUrl();

  const cachedAgg = getCachedQuery('admin_dashboard_stats', () => {
    const secStats = db.prepare(`
      SELECT
        COUNT(*) AS totalSections,
        SUM(CASE WHEN parent_id IS NULL THEN 1 ELSE 0 END) AS mainSections,
        COALESCE(SUM(views), 0) AS sectionViews
      FROM sections
    `).get();

    const itemStats = db.prepare(`
      SELECT
        COUNT(*) AS totalItems,
        SUM(CASE WHEN item_type = 'movie' THEN 1 ELSE 0 END) AS totalMovies,
        SUM(CASE WHEN item_type = 'folder' THEN 1 ELSE 0 END) AS totalFolders,
        SUM(CASE WHEN item_type = 'video' THEN 1 ELSE 0 END) AS totalVideos,
        SUM(CASE WHEN item_type = 'download' THEN 1 ELSE 0 END) AS totalDownloads,
        SUM(CASE WHEN source_type = 'manual' THEN 1 ELSE 0 END) AS manualItems,
        SUM(CASE WHEN is_featured = 1 THEN 1 ELSE 0 END) AS featuredItems,
        SUM(CASE WHEN is_exclusive = 1 THEN 1 ELSE 0 END) AS exclusiveItems,
        COALESCE(SUM(views), 0) AS itemViews
      FROM library_items
    `).get();

    const liveCnt = db.prepare('SELECT COUNT(*) AS cnt FROM live_channels WHERE is_active = 1').get();
    const pendingReq = db.prepare("SELECT COUNT(*) AS cnt FROM subscriber_requests WHERE status = 'pending'").get();
    const openReports = db.prepare("SELECT COUNT(*) AS cnt FROM subscriber_reports WHERE status = 'open'").get();
    const unreadMsgs = db.prepare('SELECT COUNT(*) AS cnt FROM subscriber_messages WHERE is_read = 0').get();
    const scanErrCnt = db.prepare('SELECT COUNT(*) AS cnt FROM scan_errors').get();
    const recentNews = db.prepare('SELECT * FROM news_items WHERE is_active = 1 ORDER BY id DESC LIMIT 3').all();
    const recentLogs = db.prepare('SELECT * FROM activity_logs ORDER BY id DESC LIMIT 8').all();
    return {
      stats: {
        totalSections: Number(secStats?.totalSections || 0),
        mainSections: Number(secStats?.mainSections || 0),
        totalItems: Number(itemStats?.totalItems || 0),
        totalMovies: Number(itemStats?.totalMovies || 0),
        totalFolders: Number(itemStats?.totalFolders || 0),
        totalVideos: Number(itemStats?.totalVideos || 0),
        totalDownloads: Number(itemStats?.totalDownloads || 0),
        manualItems: Number(itemStats?.manualItems || 0),
        featuredItems: Number(itemStats?.featuredItems || 0),
        exclusiveItems: Number(itemStats?.exclusiveItems || 0),
        totalViews: Number(secStats?.sectionViews || 0) + Number(itemStats?.itemViews || 0),
        liveChannels: Number(liveCnt?.cnt || 0),
        pendingRequests: Number(pendingReq?.cnt || 0),
        openReports: Number(openReports?.cnt || 0),
        unreadMessages: Number(unreadMsgs?.cnt || 0),
        scanErrors: Number(scanErrCnt?.cnt || 0)
      },
      recentNews,
      recentLogs
    };
  }, 8000);

  const dbSizeBytes = fs.existsSync(activeDbPath) ? fs.statSync(activeDbPath).size : 0;
  const mem = process.memoryUsage();
  const perf = getPerformanceMetricsSummary();

  res.json({
    primaryLanUrl,
    configuredHost: serverHost,
    configuredUrl: formatServerUrl(serverHost, serverRuntime.port),
    bindHost: serverRuntime.bindHost,
    configPath: serverRuntime.configPath,
    lanAddresses,
    port: serverRuntime.port,
    isPkg: IS_PKG,
    platform: `${os.platform()} ${os.arch()}`,
    hostname: os.hostname(),
    uptimeSeconds: Math.floor((Date.now() - serverRuntime.startedAtMs) / 1000),
    activeStreams: serverRuntime.activeStreams,
    memoryRssMB: Math.round(mem.rss / (1024 * 1024)),
    totalMemGB: Number((os.totalmem() / (1024 * 1024 * 1024)).toFixed(1)),
    freeMemGB: Number((os.freemem() / (1024 * 1024 * 1024)).toFixed(1)),
    dbPath: activeDbPath,
    backupsDir: activeBackupsDir,
    dbSizeFormatted: formatFileSize(dbSizeBytes),
    postersDir: POSTERS_DIR,
    defaultLibraryDir: DEFAULT_LIBRARY_DIR,
    moviesRootPath: MOVIES_ROOT_PATH,
    defaultMoviesScanPath: DEFAULT_MOVIES_SCAN_PATH,
    version: getSetting(db, 'system_version', '2.0.0'),
    instanceKey: getSetting(db, 'instance_key', ''),
    lastSyncSummary: serverRuntime.lastSyncSummary,
    performance: perf,
    stats: cachedAgg.stats,
    recentNews: cachedAgg.recentNews,
    recentLogs: cachedAgg.recentLogs,
    postRestoreSyncStatus: serverRuntime.postRestoreSyncState
  });
});

app.get('/api/admin/settings', requireAdminAuth, (_req, res) => {
  const rows = db.prepare('SELECT key, value FROM app_settings').all();
  const obj = {};
  for (const r of rows) obj[r.key] = r.value;
  obj.server_host = obj.server_host || serverRuntime.configuredHost;
  obj.server_bind_host = obj.server_bind_host || APP_CONFIG.server.bindAddress;
  obj.server_port = obj.server_port || String(serverRuntime.port);

  const configuredHost = sanitizeHost(obj.server_host, serverRuntime.configuredHost);
  const configuredPort = sanitizePort(obj.server_port, serverRuntime.port);
  const activeUrls = buildServerAccessUrls(serverRuntime.configuredHost, serverRuntime.port);
  const configuredUrls = buildServerAccessUrls(configuredHost, configuredPort);

  const downloadPolicy = resolveEffectiveDownloadPolicy(db, null);

  res.json({
    settings: obj,
    downloadPolicy,
    weekdays: ARABIC_WEEKDAYS,
    runtime: {
      activeHost: serverRuntime.configuredHost,
      activeBindHost: serverRuntime.bindHost,
      activePort: serverRuntime.port,
      configuredHost,
      configuredPort,
      restartRequired: configuredPort !== serverRuntime.port,
      suggestedPorts: APP_CONFIG.server.suggestedPorts || SUGGESTED_PORTS,
      allowPort80: APP_CONFIG.server.allowPort80 !== false,
      configPath: serverRuntime.configPath,
      activeUrls,
      configuredUrls
    }
  });
});

app.get('/api/admin/speed/status', requireAdminAuth, (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const downloadPolicy = resolveEffectiveDownloadPolicy(db, null);
  res.json({
    ok: true,
    downloadPolicy,
    weekdays: ARABIC_WEEKDAYS
  });
});

app.post('/api/admin/port/check', requireAdminAuth, requirePermission('settings'), async (req, res) => {
  const rawPort = req.body?.port ?? req.query?.port;
  const validation = validateUserPort(rawPort, { allowPort80: APP_CONFIG.server.allowPort80 !== false });
  if (!validation.valid) {
    return res.status(400).json({
      ok: false,
      available: false,
      error: 'INVALID_PORT',
      message: validation.error
    });
  }

  const targetHost = sanitizeHost(
    req.body?.host || getSetting(db, 'server_host', serverRuntime.configuredHost),
    serverRuntime.configuredHost
  );
  const targetBind = sanitizeBindAddress(
    req.body?.bindHost || getSetting(db, 'server_bind_host', APP_CONFIG.server.bindAddress),
    APP_CONFIG.server.bindAddress
  );

  const check = await checkPortAvailability(validation.port, targetBind, serverRuntime.port);
  const urls = buildServerAccessUrls(targetHost, validation.port);

  return res.json({
    ok: true,
    ...check,
    isPrivilegedPort80: validation.isPrivilegedPort80,
    urls
  });
});

// ============================================================================
// Phase 11: Real-Time LAN Chat, Private Messaging & Moderation REST APIs
// ============================================================================
function resolveChatContext(req) {
  const authUser = getOptionalAuthUser(req);
  const cfg = chatEngine.getChatSettings();
  if (!cfg.enabled && (!authUser || !isRootAdminRole(authUser.role))) {
    return { ok: false, status: 503, error: 'CHAT_DISABLED', message: 'الدردشة معطلة حالياً من قبل الإدارة.' };
  }
  if (!authUser && !cfg.allowGuests) {
    return { ok: false, status: 401, error: 'LOGIN_REQUIRED', message: 'يرجى تسجيل الدخول للمشاركة في الدردشة.' };
  }
  const guestToken = String(
    req.headers['x-chat-guest-token'] || req.query?.guestToken || req.body?.guestToken || ''
  ).trim();
  const participant = chatEngine.ensureParticipant(authUser, guestToken, extractClientIp(req));
  if (!participant) {
    return { ok: false, status: 500, error: 'CHAT_UNAVAILABLE', message: 'تعذر تهيئة جلسة الدردشة.' };
  }
  return { ok: true, authUser, participant, cfg };
}

function requireChatModerator(req, res, next) {
  requireAdminAuth(req, res, () => {
    if (!canModerateChat(req.adminUser)) {
      return res.status(403).json({ error: 'FORBIDDEN', message: 'ليست لديك صلاحية الإشراف على الدردشة.' });
    }
    return next();
  });
}

app.get('/api/chat/bootstrap', (req, res) => {
  const ctx = resolveChatContext(req);
  if (!ctx.ok) return res.status(ctx.status).json({ error: ctx.error, message: ctx.message });

  const { authUser, participant, cfg } = ctx;
  const me = chatEngine.serializeParticipant(participant, true);
  if (me.isBanned) {
    return res.status(403).json({
      error: 'CHAT_BANNED',
      message: me.banReason ? `تم حظرك من الدردشة: ${me.banReason}` : 'تم حظرك من الدردشة بواسطة الإدارة.',
      me
    });
  }

  const publicHistory = chatEngine.getRoomMessages(participant, authUser, { roomType: 'public', roomId: 'public', limit: 80 });
  const onlineUsers = chatEngine.getOnlineParticipantsList();
  const privateRooms = chatEngine.listPrivateRoomsForParticipant(participant.participant_key);

  return res.json({
    ok: true,
    me,
    canModerate: canModerateChat(authUser),
    onlineCount: onlineUsers.length,
    onlineUsers,
    messages: publicHistory.ok ? publicHistory.messages : [],
    privateRooms,
    settings: cfg
  });
});

app.post('/api/chat/profile', (req, res) => {
  const ctx = resolveChatContext(req);
  if (!ctx.ok) return res.status(ctx.status).json({ error: ctx.error, message: ctx.message });

  const { authUser, participant } = ctx;
  if (participant.is_banned) {
    return res.status(403).json({ error: 'CHAT_BANNED', message: 'تم حظرك من الدردشة.' });
  }

  let uploadedAvatarUrl;
  if (req.body?.avatarDataUrl) {
    try {
      const fileName = saveBase64Avatar(req.body.avatarDataUrl, authUser ? authUser.username : 'guest');
      uploadedAvatarUrl = `/uploads/avatars/${encodeURIComponent(fileName)}`;
      if (authUser && authUser.id) {
        db.prepare('UPDATE admin_users SET avatar_path = ? WHERE id = ?').run(fileName, authUser.id);
      }
    } catch (err) {
      return res.status(400).json({ error: 'INVALID_AVATAR', message: err.message });
    }
  } else if (req.body?.clearAvatar === true) {
    uploadedAvatarUrl = '';
  }

  const result = chatEngine.updateParticipantProfile(participant, {
    nickname: req.body?.nickname,
    avatarPreset: req.body?.avatarPreset,
    avatarUrl: uploadedAvatarUrl,
    presenceStatus: req.body?.presenceStatus
  });
  if (!result.ok) return res.status(result.status || 400).json({ error: 'PROFILE_UPDATE_FAILED', message: result.message });
  return res.json({ ok: true, me: result.participant });
});

app.get('/api/chat/messages', (req, res) => {
  const ctx = resolveChatContext(req);
  if (!ctx.ok) return res.status(ctx.status).json({ error: ctx.error, message: ctx.message });
  if (ctx.participant.is_banned) {
    return res.status(403).json({ error: 'CHAT_BANNED', message: 'تم حظرك من الدردشة.' });
  }

  const roomType = req.query.roomType === 'private' ? 'private' : 'public';
  const roomId = String(req.query.roomId || 'public').trim();
  const limit = Number.parseInt(req.query.limit || '80', 10) || 80;

  const result = chatEngine.getRoomMessages(ctx.participant, ctx.authUser, { roomType, roomId, limit });
  if (!result.ok) return res.status(result.status || 400).json({ error: 'MESSAGES_ERROR', message: result.message });
  return res.json({ ok: true, roomType, roomId, messages: result.messages });
});

app.post('/api/chat/messages', (req, res) => {
  const ctx = resolveChatContext(req);
  if (!ctx.ok) return res.status(ctx.status).json({ error: ctx.error, message: ctx.message });

  const result = chatEngine.sendMessage(ctx.participant, {
    roomType: req.body?.roomType === 'private' ? 'private' : 'public',
    roomId: req.body?.roomId || 'public',
    body: req.body?.body
  });
  if (!result.ok) {
    return res.status(result.status || 400).json({ error: result.code || 'SEND_FAILED', message: result.message });
  }
  return res.status(201).json({ ok: true, message: result.message });
});

app.get('/api/chat/dm/rooms', (req, res) => {
  const ctx = resolveChatContext(req);
  if (!ctx.ok) return res.status(ctx.status).json({ error: ctx.error, message: ctx.message });
  if (ctx.participant.is_banned) {
    return res.status(403).json({ error: 'CHAT_BANNED', message: 'تم حظرك من الدردشة.' });
  }
  const rooms = chatEngine.listPrivateRoomsForParticipant(ctx.participant.participant_key);
  return res.json({ ok: true, rooms });
});

app.post('/api/chat/dm/request', (req, res) => {
  const ctx = resolveChatContext(req);
  if (!ctx.ok) return res.status(ctx.status).json({ error: ctx.error, message: ctx.message });

  const result = chatEngine.requestPrivateChat(ctx.participant, req.body?.targetKey);
  if (!result.ok) return res.status(result.status || 400).json({ error: 'DM_REQUEST_FAILED', message: result.message });
  return res.status(201).json(result);
});

app.post('/api/chat/dm/:roomId/respond', (req, res) => {
  const ctx = resolveChatContext(req);
  if (!ctx.ok) return res.status(ctx.status).json({ error: ctx.error, message: ctx.message });

  const result = chatEngine.respondPrivateChat(ctx.participant, req.params.roomId, req.body?.decision);
  if (!result.ok) return res.status(result.status || 400).json({ error: 'DM_RESPOND_FAILED', message: result.message });
  return res.json(result);
});

app.post('/api/chat/moderate/message/:id', requireChatModerator, (req, res) => {
  const result = chatEngine.moderateMessage(req.adminUser, req.params.id, req.body?.action, req.body?.reason);
  if (!result.ok) return res.status(result.status || 400).json({ error: 'MOD_FAILED', message: result.message });
  return res.json(result);
});

app.post('/api/chat/moderate/user', requireChatModerator, (req, res) => {
  const result = chatEngine.moderateParticipant(req.adminUser, {
    targetKey: req.body?.targetKey,
    action: req.body?.action,
    durationMinutes: req.body?.durationMinutes,
    reason: req.body?.reason
  });
  if (!result.ok) return res.status(result.status || 400).json({ error: 'MOD_FAILED', message: result.message });
  return res.json(result);
});

app.get('/api/admin/chat/overview', requireChatModerator, (_req, res) => {
  const stats = chatEngine.getStats();
  const recentMessages = db.prepare(`
    SELECT * FROM chat_messages
    WHERE room_type = 'public'
    ORDER BY id DESC LIMIT 100
  `).all().map((r) => chatEngine.serializeMessage(r, true));

  const participants = db.prepare(`
    SELECT * FROM chat_participants
    ORDER BY is_banned DESC, is_muted DESC, last_seen_ms DESC
    LIMIT 150
  `).all().map((p) => chatEngine.serializeParticipant(p, false));

  const logs = db.prepare(`
    SELECT * FROM chat_moderation_logs
    ORDER BY id DESC LIMIT 80
  `).all();

  const totalMessages = db.prepare('SELECT COUNT(*) AS cnt FROM chat_messages').get()?.cnt || 0;
  const totalPrivateRooms = db.prepare("SELECT COUNT(*) AS cnt FROM chat_private_rooms WHERE status = 'accepted'").get()?.cnt || 0;

  return res.json({
    ok: true,
    stats: {
      onlineUsers: stats.onlineUsers,
      activeSockets: stats.activeSockets,
      totalMessages: Number(totalMessages),
      totalPrivateRooms: Number(totalPrivateRooms),
      mutedCount: participants.filter((p) => p.isMuted).length,
      bannedCount: participants.filter((p) => p.isBanned).length
    },
    settings: chatEngine.getChatSettings(),
    recentMessages,
    participants,
    logs
  });
});

app.put('/api/admin/chat/settings', requireChatModerator, (req, res) => {
  const body = req.body || {};
  if (body.enabled !== undefined) setSetting(db, 'chat_enabled', body.enabled ? '1' : '0');
  if (body.allowGuests !== undefined) setSetting(db, 'chat_allow_guests', body.allowGuests ? '1' : '0');
  if (body.maxMessageLength !== undefined) {
    const v = Math.max(50, Math.min(2000, Number.parseInt(body.maxMessageLength, 10) || 600));
    setSetting(db, 'chat_max_message_length', String(v));
  }
  if (body.rateLimitMax !== undefined) {
    const v = Math.max(2, Math.min(30, Number.parseInt(body.rateLimitMax, 10) || 5));
    setSetting(db, 'chat_rate_limit_max', String(v));
  }
  if (body.rateLimitWindowSec !== undefined) {
    const v = Math.max(3, Math.min(120, Number.parseInt(body.rateLimitWindowSec, 10) || 10));
    setSetting(db, 'chat_rate_limit_window_sec', String(v));
  }
  if (body.duplicateCooldownSec !== undefined) {
    const v = Math.max(3, Math.min(120, Number.parseInt(body.duplicateCooldownSec, 10) || 15));
    setSetting(db, 'chat_duplicate_cooldown_sec', String(v));
  }
  logActivity(db, req.adminUser.username, 'تحديث إعدادات الدردشة', 'تم حفظ إعدادات الدردشة والحماية من الإزعاج');
  const updatedSettings = chatEngine.getChatSettings();
  try {
    chatEngine.broadcastSystemEvent('chat:settings', { settings: updatedSettings });
  } catch (_e) { /* ignore */ }
  return res.json({ ok: true, settings: updatedSettings });
});

// ============================================================================
// Phase 12: Internal Notifications & Scheduled Popup Announcements APIs
// ============================================================================
function resolveNotificationViewerKey(req, authUser) {
  if (authUser && authUser.id) return `user:${authUser.id}`;
  const rawDevice = String(
    req.headers['x-alkamel-viewer-id'] ||
    req.headers['x-device-id'] ||
    req.query?.viewerId ||
    req.body?.viewerId ||
    ''
  ).trim();
  const cleanDevice = rawDevice.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48);
  if (cleanDevice.length >= 6) return `device:${cleanDevice}`;
  const ipHash = crypto.createHash('sha256').update(String(extractClientIp(req) || 'lan')).digest('hex').slice(0, 16);
  return `ip:${ipHash}`;
}

app.get('/api/notifications/bootstrap', (req, res) => {
  const authUser = getOptionalAuthUser(req);
  const viewerKey = resolveNotificationViewerKey(req, authUser);
  const limit = Number.parseInt(req.query.limit || '50', 10) || 50;
  const notifState = notificationsService.listNotificationsForViewer({ viewerKey, authUser, limit });
  const activeAnnouncements = notificationsService.listActiveAnnouncementsForViewer(viewerKey, Date.now());
  const settings = notificationsService.getNotificationSettings();

  return res.json({
    ok: true,
    viewerKey,
    settings,
    preferences: notifState.preferences,
    unreadCount: notifState.unreadCount,
    notifications: notifState.notifications,
    announcements: activeAnnouncements,
    activeAnnouncements
  });
});

app.post('/api/notifications/:id/read', (req, res) => {
  const authUser = getOptionalAuthUser(req);
  const viewerKey = resolveNotificationViewerKey(req, authUser);
  const ok = notificationsService.markNotificationRead(viewerKey, req.params.id);
  return res.json({ ok });
});

app.post('/api/notifications/read-all', (req, res) => {
  const authUser = getOptionalAuthUser(req);
  const viewerKey = resolveNotificationViewerKey(req, authUser);
  const marked = notificationsService.markAllNotificationsRead(viewerKey, authUser);
  return res.json({ ok: true, marked });
});

app.put('/api/notifications/preferences', (req, res) => {
  const authUser = getOptionalAuthUser(req);
  const viewerKey = resolveNotificationViewerKey(req, authUser);
  const preferences = notificationsService.saveViewerPreferences(viewerKey, req.body || {});
  return res.json({ ok: true, preferences });
});

app.get('/api/announcements/active', (req, res) => {
  const authUser = getOptionalAuthUser(req);
  const viewerKey = resolveNotificationViewerKey(req, authUser);
  const nowParam = req.query.nowMs ? Number.parseInt(req.query.nowMs, 10) : Date.now();
  const effectiveNow = Number.isFinite(nowParam) && nowParam > 0 && isRootAdminRole(authUser?.role) ? nowParam : Date.now();
  const activeAnnouncements = notificationsService.listActiveAnnouncementsForViewer(viewerKey, effectiveNow);
  return res.json({ ok: true, announcements: activeAnnouncements, activeAnnouncements });
});

app.post('/api/announcements/:id/track', (req, res) => {
  const authUser = getOptionalAuthUser(req);
  const viewerKey = resolveNotificationViewerKey(req, authUser);
  const eventType = String(req.body?.event || 'impression').trim().toLowerCase();
  const result = notificationsService.trackAnnouncementEvent(req.params.id, viewerKey, eventType, Date.now());
  if (!result.ok) return res.status(400).json({ error: 'INVALID_EVENT', message: 'تعذر تسجيل حالة الإعلان.' });
  return res.json({ ok: true });
});

// Admin-controlled Notifications & Announcements Management
app.get('/api/admin/notifications/overview', requireAdminAuth, requirePermission('news'), (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const nowMs = Date.now();
  const settings = notificationsService.getNotificationSettings();
  const notifications = notificationsService.listAllNotificationsAdmin(120);
  const announcements = notificationsService.listAllAnnouncements(nowMs);
  const users = db.prepare('SELECT id, username, display_name, role, is_active FROM admin_users ORDER BY id ASC').all()
    .map((u) => ({ id: Number(u.id), username: u.username, displayName: u.display_name || u.username, role: u.role, isActive: Boolean(u.is_active) }));
  const sections = db.prepare('SELECT id, name FROM sections WHERE is_hidden = 0 ORDER BY sort_order ASC, id ASC').all()
    .map((s) => ({ id: Number(s.id), name: s.name }));

  const counts = {
    totalNotifications: notifications.length,
    totalAnnouncements: announcements.length,
    activeAnnouncements: announcements.filter((a) => a.lifecycleState === 'active').length,
    scheduledAnnouncements: announcements.filter((a) => a.lifecycleState === 'scheduled').length,
    stoppedAnnouncements: announcements.filter((a) => a.lifecycleState === 'stopped').length,
    expiredAnnouncements: announcements.filter((a) => a.lifecycleState === 'expired').length
  };
  const promoBanners = notificationsService.listPromoBanners();

  return res.json({ ok: true, counts, stats: counts, settings, notifications, announcements, promoBanners, users, sections });
});

function normalizeJsonBody(rawBody) {
  if (rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)) return rawBody;
  if (typeof rawBody === 'string' && rawBody.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(rawBody);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch (_e) { /* ignore */ }
  }
  return {};
}

app.put('/api/admin/notifications/settings', requireAdminAuth, requirePermission('news'), (req, res) => {
  try {
    const body = normalizeJsonBody(req.body);
    const settings = notificationsService.updateNotificationSettings(body, req.adminUser.username);
    invalidateQueryCache('setting:');
    return res.json({ ok: true, settings });
  } catch (err) {
    return res.status(400).json({ error: 'INVALID_NOTIFICATION_SETTINGS', field: err.field || '', message: err.message });
  }
});

// Promo Banner Slider Images Management (Theme 2 Rotating Top Banner)
app.get('/api/admin/promo-banners', requireAdminAuth, requirePermission('news'), (_req, res) => {
  const settings = notificationsService.getNotificationSettings();
  const slides = notificationsService.listPromoBanners();
  return res.json({
    ok: true,
    enabled: settings.showPromoBannerSlider,
    intervalSec: settings.promoBannerIntervalSec,
    lines: settings.promoBannerLines,
    slides
  });
});

app.post('/api/admin/promo-banners', requireAdminAuth, requirePermission('news'), (req, res) => {
  try {
    const body = normalizeJsonBody(req.body);
    const actor = req.adminUser.displayName || req.adminUser.username;
    if (Array.isArray(body.slides)) {
      const created = notificationsService.createPromoBannersBatch(body.slides, actor);
      return res.status(201).json({ ok: true, slides: created, slide: created[0] || null });
    }
    const slide = notificationsService.createPromoBanner(body, actor);
    return res.status(201).json({ ok: true, slide, slides: [slide] });
  } catch (err) {
    return res.status(400).json({ error: 'INVALID_PROMO_BANNER', field: err.field || '', message: err.message });
  }
});

app.put('/api/admin/promo-banners/reorder', requireAdminAuth, requirePermission('news'), (req, res) => {
  try {
    const body = normalizeJsonBody(req.body);
    const slides = notificationsService.reorderPromoBanners(
      body.orderedIds,
      req.adminUser.displayName || req.adminUser.username
    );
    return res.json({ ok: true, slides });
  } catch (err) {
    return res.status(400).json({ error: 'INVALID_PROMO_BANNER', field: err.field || '', message: err.message });
  }
});

app.put('/api/admin/promo-banners/:id', requireAdminAuth, requirePermission('news'), (req, res) => {
  try {
    const body = normalizeJsonBody(req.body);
    const slide = notificationsService.updatePromoBanner(
      req.params.id,
      body,
      req.adminUser.displayName || req.adminUser.username
    );
    return res.json({ ok: true, slide });
  } catch (err) {
    return res.status(400).json({ error: 'INVALID_PROMO_BANNER', field: err.field || '', message: err.message });
  }
});

app.delete('/api/admin/promo-banners/:id', requireAdminAuth, requirePermission('news'), (req, res) => {
  const deleted = notificationsService.deletePromoBanner(
    req.params.id,
    req.adminUser.displayName || req.adminUser.username
  );
  if (!deleted) return res.status(404).json({ error: 'NOT_FOUND', message: 'صورة البنر غير موجودة.' });
  return res.json({ ok: true });
});

app.post('/api/admin/notifications', requireAdminAuth, requirePermission('news'), (req, res) => {
  try {
    const body = normalizeJsonBody(req.body);
    const notification = notificationsService.createNotification({
      type: body.type === 'system' ? 'system' : 'admin',
      title: body.title,
      body: body.body || '',
      level: body.level || 'info',
      internalLink: body.internalLink || '',
      targetUserId: body.targetUserId || null,
      targetRole: body.targetRole || '',
      createdBy: req.adminUser.displayName || req.adminUser.username
    });
    logActivity(db, req.adminUser.username, 'إرسال إشعار إداري', notification.title);
    return res.status(201).json({ ok: true, notification });
  } catch (err) {
    return res.status(400).json({ error: 'INVALID_NOTIFICATION', field: err.field || '', message: err.message });
  }
});

app.delete('/api/admin/notifications/:id', requireAdminAuth, requirePermission('news'), (req, res) => {
  const deleted = notificationsService.deleteNotification(req.params.id, req.adminUser.username);
  if (!deleted) return res.status(404).json({ error: 'NOT_FOUND', message: 'الإشعار غير موجود.' });
  return res.json({ ok: true });
});

app.post('/api/admin/announcements', requireAdminAuth, requirePermission('news'), (req, res) => {
  try {
    const body = normalizeJsonBody(req.body);
    const announcement = notificationsService.createAnnouncement(
      body,
      req.adminUser.displayName || req.adminUser.username
    );
    return res.status(201).json({ ok: true, announcement });
  } catch (err) {
    return res.status(400).json({ error: 'INVALID_ANNOUNCEMENT', field: err.field || '', message: err.message });
  }
});

app.put('/api/admin/announcements/:id', requireAdminAuth, requirePermission('news'), (req, res) => {
  try {
    const body = normalizeJsonBody(req.body);
    const announcement = notificationsService.updateAnnouncement(
      req.params.id,
      body,
      req.adminUser.displayName || req.adminUser.username
    );
    return res.json({ ok: true, announcement });
  } catch (err) {
    return res.status(400).json({ error: 'INVALID_ANNOUNCEMENT', field: err.field || '', message: err.message });
  }
});

app.post('/api/admin/announcements/:id/stop', requireAdminAuth, requirePermission('news'), (req, res) => {
  const announcement = notificationsService.stopAnnouncement(
    req.params.id,
    req.adminUser.displayName || req.adminUser.username
  );
  if (!announcement) return res.status(404).json({ error: 'NOT_FOUND', message: 'الإعلان غير موجود.' });
  return res.json({ ok: true, announcement });
});

app.post('/api/admin/announcements/:id/resume', requireAdminAuth, requirePermission('news'), (req, res) => {
  const announcement = notificationsService.resumeAnnouncement(
    req.params.id,
    req.adminUser.displayName || req.adminUser.username
  );
  if (!announcement) return res.status(404).json({ error: 'NOT_FOUND', message: 'الإعلان غير موجود.' });
  return res.json({ ok: true, announcement });
});

app.delete('/api/admin/announcements/:id', requireAdminAuth, requirePermission('news'), (req, res) => {
  const deleted = notificationsService.deleteAnnouncement(
    req.params.id,
    req.adminUser.displayName || req.adminUser.username
  );
  if (!deleted) return res.status(404).json({ error: 'NOT_FOUND', message: 'الإعلان غير موجود.' });
  return res.json({ ok: true });
});

// ============================================================================
// Phase 13: Executive Dashboard, Real Analytics, Audit/Error Logs & Exports
// ============================================================================
app.get('/api/admin/reports/overview', requireAdminAuth, requirePermission('dashboard'), (req, res) => {
  const period = reportsService.normalizePeriod(req.query.period);
  const overview = reportsService.getExecutiveOverview(period);
  return res.json({ ok: true, ...overview });
});

app.get('/api/admin/reports/period', requireAdminAuth, requirePermission('dashboard'), (req, res) => {
  const period = reportsService.normalizePeriod(req.query.period);
  const report = reportsService.getPeriodReport(period);
  return res.json({ ok: true, report });
});

app.get('/api/admin/reports/errors', requireAdminAuth, requirePermission('logs'), (req, res) => {
  const source = String(req.query.source || 'all');
  const limit = Number.parseInt(req.query.limit || '100', 10) || 100;
  const data = reportsService.getErrorLogs({ source, limit });
  return res.json({ ok: true, ...data });
});

app.get('/api/admin/reports/operations', requireAdminAuth, requirePermission('logs'), (req, res) => {
  const source = String(req.query.source || 'all');
  const limit = Number.parseInt(req.query.limit || '120', 10) || 120;
  const data = reportsService.getAdminOperationsLog({ source, limit });
  return res.json({ ok: true, ...data });
});

app.get('/api/admin/reports/export', requireAdminAuth, requirePermission('logs'), (req, res) => {
  const period = reportsService.normalizePeriod(req.query.period);
  const format = reportsService.normalizeFormat(req.query.format);
  const payload = reportsService.buildExportPayload(period, format);
  logActivity(
    db,
    req.adminUser.username,
    'تصدير تقرير لوحة التحكم',
    `صيغة: ${payload.format.toUpperCase()} — فترة: ${period}`
  );
  res.setHeader('Content-Type', payload.contentType);
  res.setHeader('Content-Disposition', `attachment; filename="${payload.filename}"`);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'no-store');
  return res.send(payload.body);
});

app.put('/api/admin/settings', requireAdminAuth, requirePermission('settings'), async (req, res) => {
  const allowedKeys = new Set([
    'site_name', 'site_subtitle', 'server_host', 'server_bind_host', 'server_port',
    'default_theme', 'accent_color', 'new_badge_days', 'show_live_button',
    'show_app_promo_card', 'show_app_hero_cta', 'show_app_wide_banner', 'app_promo_url',
    'show_new_badge', 'show_views_counter', 'enable_speed_limit',
    'global_view_speed_kbps', 'global_download_speed_kbps', 'global_allow_downloads',
    ...DOWNLOAD_SCHEDULE_SETTING_KEYS,
    'allowed_download_extensions', 'chat_enabled', 'chat_allow_guests',
    'chat_max_message_length', 'chat_rate_limit_max', 'chat_rate_limit_window_sec',
    'chat_duplicate_cooldown_sec', 'auto_scan_interval_minutes', 'terms_text', 'team_text',
    'notifications_enabled', 'popups_enabled', 'movies_root_path', 'default_movies_scan_path'
  ]);
  const updates = req.body?.settings || req.body || {};
  const skipPortCheck = req.body?.skipPortCheck === true;
  let networkConfigTouched = false;
  let validatedPort = null;
  let portCheckResult = null;

  // Pre-validate and check port availability BEFORE mutating DB/config
  if (Object.prototype.hasOwnProperty.call(updates, 'server_port')) {
    const portValidation = validateUserPort(updates.server_port, {
      allowPort80: APP_CONFIG.server.allowPort80 !== false
    });
    if (!portValidation.valid) {
      return res.status(400).json({
        error: 'INVALID_PORT',
        message: portValidation.error
      });
    }
    validatedPort = portValidation.port;

    const targetBind = Object.prototype.hasOwnProperty.call(updates, 'server_bind_host')
      ? sanitizeBindAddress(updates.server_bind_host, APP_CONFIG.server.bindAddress)
      : sanitizeBindAddress(getSetting(db, 'server_bind_host', APP_CONFIG.server.bindAddress), APP_CONFIG.server.bindAddress);

    if (!skipPortCheck) {
      portCheckResult = await checkPortAvailability(validatedPort, targetBind, serverRuntime.port);
      if (!portCheckResult.available) {
        return res.status(409).json({
          error: 'PORT_IN_USE',
          message: portCheckResult.message,
          port: validatedPort,
          portCheck: portCheckResult
        });
      }
    }
  }

  // Pre-validate app_promo_url and active_theme_id before starting the atomic settings transaction
  let validatedPromoUrl = null;
  if (Object.prototype.hasOwnProperty.call(updates, 'app_promo_url')) {
    try {
      validatedPromoUrl = sanitizeAppPromoUrl(updates.app_promo_url);
    } catch (promoErr) {
      return res.status(400).json({ error: 'INVALID_APP_PROMO_URL', field: 'app_promo_url', message: promoErr.message });
    }
  }

  let themeError = null;
  const applySettingsTx = db.transaction(() => {
    for (const [k, v] of Object.entries(updates)) {
      if (k === 'active_theme_id') {
        try {
          activateTheme(db, activeThemesDir, String(v || DEFAULT_THEME_ID), BUILTIN_THEMES_DIR);
          invalidateQueryCache();
        } catch (themeErr) {
          themeError = themeErr;
          throw themeErr;
        }
        continue;
      }
      if (!allowedKeys.has(k)) continue;
      if (k === 'server_host') {
        const cleanHost = sanitizeHost(v, serverRuntime.configuredHost);
        setSetting(db, k, cleanHost);
        serverRuntime.configuredHost = cleanHost;
        networkConfigTouched = true;
      } else if (k === 'server_bind_host') {
        const cleanBind = sanitizeBindAddress(v, '10.10.10.10');
        setSetting(db, k, cleanBind);
        networkConfigTouched = true;
      } else if (k === 'server_port') {
        const cleanPort = validatedPort || sanitizePort(v, serverRuntime.port);
        setSetting(db, k, String(cleanPort));
        networkConfigTouched = true;
      } else if (k === 'allowed_download_extensions') {
        const cleanExts = serializeAllowedExtensions(v);
        setSetting(db, k, cleanExts);
        invalidateSearchCache();
      } else if (k === 'download_pause_schedule_enabled') {
        const enabledVal = (v === true || v === 1 || String(v) === '1' || String(v).toLowerCase() === 'true') ? '1' : '0';
        setSetting(db, k, enabledVal);
      } else if (k === 'download_pause_schedule_days') {
        setSetting(db, k, serializeScheduleDays(v));
      } else if (k === 'download_pause_schedule_start') {
        setSetting(db, k, normalizeScheduleTime(v, '20:00'));
      } else if (k === 'download_pause_schedule_end') {
        setSetting(db, k, normalizeScheduleTime(v, '23:59'));
      } else if (k === 'download_pause_schedule_timezone') {
        setSetting(db, k, sanitizeTimezone(v));
      } else if (k === 'app_promo_url') {
        setSetting(db, k, validatedPromoUrl !== null ? validatedPromoUrl : '');
      } else {
        setSetting(db, k, String(v ?? ''));
      }
    }
  });

  try {
    applySettingsTx();
  } catch (txErr) {
    if (themeError) {
      return res.status(400).json({ error: themeError.message || 'تعذر تفعيل الواجهة المحددة.' });
    }
    throw txErr;
  }
  invalidateQueryCache();

  const savedHost = sanitizeHost(getSetting(db, 'server_host', serverRuntime.configuredHost), serverRuntime.configuredHost);
  const savedBind = sanitizeBindAddress(getSetting(db, 'server_bind_host', APP_CONFIG.server.bindAddress), APP_CONFIG.server.bindAddress);
  const savedPort = sanitizePort(getSetting(db, 'server_port', String(serverRuntime.port)), serverRuntime.port);

  let configSaveResult = null;
  if (networkConfigTouched && !serverRuntime.skipConfigFileSave) {
    configSaveResult = saveServerConfig({
      host: savedHost,
      bindAddress: savedBind,
      port: savedPort
    });
  }

  if ('auto_scan_interval_minutes' in updates) {
    configurePeriodicScan(Number.parseInt(updates.auto_scan_interval_minutes || '0', 10) || 0);
  }

  logActivity(db, req.adminUser.username, 'تحديث الإعدادات', networkConfigTouched
    ? `تم تحديث إعدادات السيرفر (${savedHost}:${savedPort})`
    : 'تم حفظ إعدادات النظام والواجهة');

  const urls = buildServerAccessUrls(savedHost, savedPort);
  const downloadPolicy = resolveEffectiveDownloadPolicy(db, null);

  return res.json({
    ok: true,
    restartRequired: networkConfigTouched && savedPort !== serverRuntime.port,
    networkConfigTouched,
    configFileUpdated: Boolean(configSaveResult?.saved),
    envFileUpdated: Boolean(configSaveResult?.envUpdated),
    host: savedHost,
    bindHost: savedBind,
    port: savedPort,
    activePort: serverRuntime.port,
    portCheck: portCheckResult,
    urls,
    downloadPolicy
  });
});

// Portal Themes Manager APIs (List, Safe ZIP/HTML Upload, Instant Activation, Protected Deletion)
const rawThemeUploadMiddleware = express.raw({
  type: [
    'application/octet-stream',
    'application/zip',
    'application/x-zip-compressed',
    'application/x-zip',
    'text/html',
    'binary/octet-stream'
  ],
  limit: '25mb'
});

app.get('/api/admin/themes', requireAdminAuth, requirePermission('settings'), (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const data = listInstalledThemes(db, activeThemesDir, BUILTIN_THEMES_DIR);
  res.json({
    ok: true,
    activeThemeId: data.activeThemeId,
    themes: data.themes.map((t) => ({
      ...t,
      sizeFormatted: t.sizeBytes > 0 ? formatFileSize(t.sizeBytes) : ''
    }))
  });
});

app.post('/api/admin/themes/upload', requireAdminAuth, requirePermission('settings'), rawThemeUploadMiddleware, (req, res) => {
  try {
    let buffer = null;
    let fileName = 'custom-theme.zip';
    let customName = '';

    if (Buffer.isBuffer(req.body) && req.body.length > 0) {
      buffer = req.body;
      const rawFileHdr = String(req.headers['x-theme-file-name'] || '').trim();
      const rawNameHdr = String(req.headers['x-theme-name'] || '').trim();
      if (rawFileHdr) {
        try { fileName = decodeURIComponent(rawFileHdr); } catch (_e) { fileName = rawFileHdr; }
      }
      if (rawNameHdr) {
        try { customName = decodeURIComponent(rawNameHdr); } catch (_e) { customName = rawNameHdr; }
      }
    } else if (req.body && typeof req.body === 'object' && req.body.fileBase64) {
      const cleaned = String(req.body.fileBase64).replace(/^data:[^;]+;base64,/, '').replace(/\s+/g, '');
      buffer = Buffer.from(cleaned, 'base64');
      fileName = String(req.body.fileName || 'custom-theme.zip').trim();
      customName = String(req.body.name || '').trim();
    } else {
      return res.status(400).json({ error: 'يرجى اختيار ملف واجهة (.zip أو .html) للرفع.' });
    }

    if (buffer.length > MAX_THEME_ARCHIVE_BYTES) {
      return res.status(400).json({ error: 'حجم ملف الواجهة يتجاوز الحد المسموح (25MB).' });
    }

    const installed = installThemeFromBuffer(db, activeThemesDir, buffer, fileName, {
      name: customName,
      createdBy: req.adminUser.username
    });
    invalidateQueryCache();

    logActivity(
      db,
      req.adminUser.username,
      'إضافة واجهة جديدة',
      `تم رفع وتثبيت الواجهة «${installed.name}» (${installed.filesCount} ملف — ${formatFileSize(installed.sizeBytes) || `${installed.sizeBytes} B`})`
    );

    res.setHeader('Cache-Control', 'no-store');
    return res.status(201).json({
      ok: true,
      theme: {
        ...installed,
        sizeFormatted: formatFileSize(installed.sizeBytes) || `${installed.sizeBytes} B`
      },
      message: `تمت إضافة الواجهة «${installed.name}» بنجاح`
    });
  } catch (err) {
    logger.warn('فشل رفع واجهة جديدة', { actor: req.adminUser.username, error: err.message });
    return res.status(400).json({ error: err.message || 'فشل تثبيت الواجهة الجديدة.' });
  }
});

app.post('/api/admin/themes/:id/activate', requireAdminAuth, requirePermission('settings'), (req, res) => {
  try {
    const themeId = String(req.params.id || '').trim();
    const result = activateTheme(db, activeThemesDir, themeId, BUILTIN_THEMES_DIR);
    invalidateQueryCache();
    logActivity(
      db,
      req.adminUser.username,
      'تغيير واجهة المشتركين',
      `تم تفعيل الواجهة «${result.theme.name}» (${result.activeThemeId}) فوراً`
    );
    res.setHeader('Cache-Control', 'no-store');
    return res.json({
      ok: true,
      activeThemeId: result.activeThemeId,
      theme: result.theme,
      message: `تم تفعيل الواجهة «${result.theme.name}» فوراً`
    });
  } catch (err) {
    return res.status(400).json({ error: err.message || 'تعذر تفعيل الواجهة.' });
  }
});

app.delete('/api/admin/themes/:id', requireAdminAuth, requirePermission('settings'), (req, res) => {
  try {
    const themeId = String(req.params.id || '').trim();
    const result = deleteTheme(db, activeThemesDir, themeId);
    invalidateQueryCache();
    logActivity(
      db,
      req.adminUser.username,
      'حذف واجهة مخصصة',
      `تم حذف الواجهة «${result.name}» (${result.id})`,
      'warn'
    );
    res.setHeader('Cache-Control', 'no-store');
    return res.json({
      ok: true,
      deletedId: result.id,
      message: `تم حذف الواجهة «${result.name}» بنجاح`
    });
  } catch (err) {
    return res.status(400).json({ error: err.message || 'تعذر حذف الواجهة.' });
  }
});

app.get('/api/admin/events', requireAdminAuth, requirePermission('logs'), (_req, res) => {
  const logs = db.prepare('SELECT * FROM activity_logs ORDER BY id DESC LIMIT 200').all();
  res.json({ logs });
});

app.delete('/api/admin/events', requireAdminAuth, requirePermission('logs'), (req, res) => {
  db.prepare('DELETE FROM activity_logs').run();
  logActivity(db, req.adminUser.username, 'مسح سجل الأحداث', 'تم تنظيف سجل الأحداث السابق');
  res.json({ ok: true });
});

// Watch & View History APIs
app.get('/api/admin/watch-history', requireAdminAuth, requirePermission('logs'), (req, res) => {
  const limit = Math.min(500, Math.max(10, Number.parseInt(req.query.limit || '150', 10) || 150));
  const history = db.prepare('SELECT * FROM watch_history ORDER BY id DESC LIMIT ?').all(limit);
  const totalCount = Number(db.prepare('SELECT COUNT(*) AS cnt FROM watch_history').get()?.cnt || 0);
  res.json({ history, totalCount });
});

app.delete('/api/admin/watch-history', requireAdminAuth, requirePermission('logs'), (req, res) => {
  db.prepare('DELETE FROM watch_history').run();
  logActivity(db, req.adminUser.username, 'مسح سجل المشاهدة', 'تم تنظيف سجل المشاهدة');
  res.json({ ok: true });
});

// Scan Errors (Unreadable Files / Folders / Offline Drives) APIs
app.get('/api/admin/scan-errors', requireAdminAuth, requirePermission('logs'), (req, res) => {
  const limit = Math.min(300, Math.max(10, Number.parseInt(req.query.limit || '150', 10) || 150));
  const errors = db.prepare('SELECT * FROM scan_errors ORDER BY id DESC LIMIT ?').all(limit);
  const totalCount = Number(db.prepare('SELECT COUNT(*) AS cnt FROM scan_errors').get()?.cnt || 0);
  res.json({ errors, totalCount });
});

app.delete('/api/admin/scan-errors', requireAdminAuth, requirePermission('logs'), (req, res) => {
  clearAllScanErrors(db);
  logActivity(db, req.adminUser.username, 'مسح سجل أخطاء الفحص', 'تم تنظيف سجل أخطاء الفحص');
  res.json({ ok: true });
});

// Persistent Library Paths Registry APIs
app.get('/api/admin/library-paths', requireAdminAuth, (_req, res) => {
  const rows = db.prepare(`
    SELECT lp.*, s.name AS section_name
    FROM library_paths lp
    LEFT JOIN sections s ON s.id = lp.section_id
    ORDER BY lp.id ASC
  `).all();
  res.json({
    paths: rows.map((r) => ({
      id: r.id,
      label: r.label,
      diskPath: r.disk_path,
      sectionId: r.section_id,
      sectionName: r.section_name || '',
      mediaType: r.media_type,
      isEnabled: Boolean(r.is_enabled),
      autoScan: Boolean(r.auto_scan),
      existsOnDisk: Boolean(r.disk_path && fs.existsSync(r.disk_path)),
      lastScanAt: r.last_scan_at || null,
      createdAt: r.created_at
    }))
  });
});

app.post('/api/admin/library-paths', requireAdminAuth, requirePermission('paths'), (req, res) => {
  const label = String(req.body?.label || '').trim();
  const diskPath = normalizeDiskPath(req.body?.diskPath || '');
  const sectionId = req.body?.sectionId ? Number.parseInt(req.body.sectionId, 10) : null;
  const mediaType = String(req.body?.mediaType || 'mixed').trim();
  const isEnabled = req.body?.isEnabled !== false ? 1 : 0;
  const autoScan = req.body?.autoScan !== false ? 1 : 0;

  if (!label || !diskPath) {
    return res.status(400).json({ error: 'اسم المكتبة ومسار القرص مطلوبان.' });
  }
  if (isBlockedSystemPath(diskPath) || !isWithinAllowedEnvRoots(diskPath)) {
    return res.status(403).json({ error: 'هذا المسار محظور لحماية ملفات نظام Windows.' });
  }

  try {
    const inserted = db.prepare(`
      INSERT INTO library_paths (label, disk_path, section_id, media_type, is_enabled, auto_scan)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(label, diskPath, Number.isInteger(sectionId) ? sectionId : null, mediaType, isEnabled, autoScan);
    logActivity(db, req.adminUser.username, 'إضافة مسار مكتبة', `${label}: ${diskPath}`);
    res.status(201).json({ ok: true, id: inserted.lastInsertRowid, diskPath });
  } catch (err) {
    if (String(err.message || '').includes('UNIQUE')) {
      return res.status(409).json({ error: 'مسار المكتبة مسجّل مسبقاً.' });
    }
    return res.status(500).json({ error: err.message });
  }
});

app.put('/api/admin/library-paths/:id', requireAdminAuth, requirePermission('paths'), (req, res) => {
  const id = Number.parseInt(req.params.id, 10);
  const existing = db.prepare('SELECT * FROM library_paths WHERE id = ?').get(id);
  if (!existing) return res.status(404).json({ error: 'مسار المكتبة غير موجود.' });

  const label = req.body?.label !== undefined ? String(req.body.label).trim() || existing.label : existing.label;
  const diskPath = req.body?.diskPath !== undefined ? normalizeDiskPath(req.body.diskPath) : existing.disk_path;
  const sectionId = req.body?.sectionId !== undefined
    ? (req.body.sectionId ? Number.parseInt(req.body.sectionId, 10) : null)
    : existing.section_id;
  const mediaType = req.body?.mediaType !== undefined ? String(req.body.mediaType).trim() : existing.media_type;
  const isEnabled = req.body?.isEnabled !== undefined ? (req.body.isEnabled ? 1 : 0) : existing.is_enabled;
  const autoScan = req.body?.autoScan !== undefined ? (req.body.autoScan ? 1 : 0) : existing.auto_scan;

  if (!diskPath || isBlockedSystemPath(diskPath) || !isWithinAllowedEnvRoots(diskPath)) {
    return res.status(403).json({ error: 'هذا المسار غير مسموح به.' });
  }

  db.prepare(`
    UPDATE library_paths
    SET label = ?, disk_path = ?, section_id = ?, media_type = ?, is_enabled = ?, auto_scan = ?, updated_at = datetime('now')
    WHERE id = ?
  `).run(label, diskPath, Number.isInteger(sectionId) ? sectionId : null, mediaType, isEnabled, autoScan, id);

  logActivity(db, req.adminUser.username, 'تعديل مسار مكتبة', `${label}: ${diskPath}`);
  res.json({ ok: true });
});

app.delete('/api/admin/library-paths/:id', requireAdminAuth, requirePermission('paths'), (req, res) => {
  const id = Number.parseInt(req.params.id, 10);
  const existing = db.prepare('SELECT * FROM library_paths WHERE id = ?').get(id);
  if (!existing) return res.status(404).json({ error: 'مسار المكتبة غير موجود.' });
  db.prepare('DELETE FROM library_paths WHERE id = ?').run(id);
  logActivity(db, req.adminUser.username, 'حذف مسار مكتبة', existing.disk_path, 'warn');
  res.json({ ok: true });
});

function relinkRestoredPostersInDb(dbRef, primaryPostersDir, fallbackPostersDir, announcementsDir = activeAnnouncementsDir, bannersDir = activeBannersDir) {
  if (!dbRef) return { sectionsRelinked: 0, itemsRelinked: 0, diskPostersRelinked: 0, bannersRelinked: 0, announcementsRelinked: 0, totalRelinked: 0 };
  const buildDirMap = (dirs) => {
    const map = new Map();
    for (const dirPath of dirs) {
      if (!dirPath || !fs.existsSync(dirPath)) continue;
      try {
        for (const ent of fs.readdirSync(dirPath, { withFileTypes: true })) {
          if (!ent.isFile()) continue;
          const lower = ent.name.toLowerCase();
          if (!map.has(lower)) map.set(lower, ent.name);
        }
      } catch (_e) { /* ignore */ }
    }
    return map;
  };

  const posterMap = buildDirMap([primaryPostersDir, fallbackPostersDir && fallbackPostersDir !== primaryPostersDir ? fallbackPostersDir : ''].filter(Boolean));
  const announcementMap = buildDirMap([announcementsDir, ANNOUNCEMENTS_DIR !== announcementsDir ? ANNOUNCEMENTS_DIR : ''].filter(Boolean));
  const bannerMap = buildDirMap([bannersDir, BANNERS_DIR !== bannersDir ? BANNERS_DIR : ''].filter(Boolean));

  let sectionsRelinked = 0;
  let itemsRelinked = 0;
  let diskPostersRelinked = 0;
  let announcementsRelinked = 0;
  let bannersRelinked = 0;

  const runRelinkTx = dbRef.transaction(() => {
    try {
      const secRows = dbRef.prepare("SELECT id, poster_path FROM sections WHERE poster_path IS NOT NULL AND poster_path != ''").all();
      const updSec = dbRef.prepare('UPDATE sections SET poster_path = ? WHERE id = ?');
      for (const s of secRows) {
        const raw = String(s.poster_path || '').trim();
        const base = path.basename(raw.replace(/\\/g, '/').split(/[?#]/)[0]);
        const matched = posterMap.get(base.toLowerCase());
        if (matched && matched !== raw) {
          updSec.run(matched, s.id);
          sectionsRelinked += 1;
        }
      }
    } catch (_e) { /* non-fatal */ }

    try {
      const annRows = dbRef.prepare("SELECT id, image_path FROM popup_announcements WHERE image_path IS NOT NULL AND image_path != ''").all();
      const updAnn = dbRef.prepare('UPDATE popup_announcements SET image_path = ? WHERE id = ?');
      for (const a of annRows) {
        const raw = String(a.image_path || '').trim();
        if (/^https?:\/\//i.test(raw)) continue;
        const base = path.basename(raw.replace(/\\/g, '/').split(/[?#]/)[0]);
        const matched = announcementMap.get(base.toLowerCase());
        if (matched && matched !== raw) {
          updAnn.run(matched, a.id);
          announcementsRelinked += 1;
        }
      }
    } catch (_e) { /* non-fatal */ }

    try {
      const bannerRows = dbRef.prepare("SELECT id, image_path FROM promo_banner_slides WHERE image_path IS NOT NULL AND image_path != ''").all();
      const updBanner = dbRef.prepare('UPDATE promo_banner_slides SET image_path = ? WHERE id = ?');
      for (const b of bannerRows) {
        const raw = String(b.image_path || '').trim();
        if (/^https?:\/\//i.test(raw)) continue;
        const base = path.basename(raw.replace(/\\/g, '/').split(/[?#]/)[0]);
        const matched = bannerMap.get(base.toLowerCase());
        if (matched && matched !== raw) {
          updBanner.run(matched, b.id);
          bannersRelinked += 1;
        }
      }
    } catch (_e) { /* non-fatal */ }

    try {
      const itemRows = dbRef.prepare(`
        SELECT id, item_type, full_path, custom_poster_path, disk_poster_path, selected_poster_path
        FROM library_items
        WHERE is_hidden = 0
      `).all();
      const updCustom = dbRef.prepare('UPDATE library_items SET custom_poster_path = ? WHERE id = ?');
      const updDisk = dbRef.prepare('UPDATE library_items SET disk_poster_path = ?, selected_poster_path = ? WHERE id = ?');
      const sidecarExts = ['.jpg', '.jpeg', '.png', '.webp', '.gif'];

      for (const it of itemRows) {
        if (it.custom_poster_path) {
          const rawCustom = String(it.custom_poster_path).trim();
          const base = path.basename(rawCustom.replace(/\\/g, '/').split(/[?#]/)[0]);
          const matched = posterMap.get(base.toLowerCase());
          if (matched && matched !== rawCustom) {
            updCustom.run(matched, it.id);
            itemsRelinked += 1;
          }
        }

        const fullPath = String(it.full_path || '').trim();
        if (!fullPath) continue;
        const curSelected = String(it.selected_poster_path || '').trim();
        const curDisk = String(it.disk_poster_path || '').trim();
        const hasValidSelected = Boolean(curSelected && fs.existsSync(curSelected));
        const hasValidDisk = Boolean(curDisk && fs.existsSync(curDisk));
        if (hasValidSelected || hasValidDisk) {
          if (curSelected && !hasValidSelected && hasValidDisk) {
            updDisk.run(curDisk, '', it.id);
            diskPostersRelinked += 1;
          }
          continue;
        }

        if (!fs.existsSync(fullPath)) continue;
        let detected = '';
        try {
          if (it.item_type === 'folder') {
            const entries = fs.readdirSync(fullPath, { withFileTypes: true });
            detected = findFolderPosterFile(entries, fullPath) || '';
          } else {
            const dir = path.dirname(fullPath);
            const stem = path.basename(fullPath, path.extname(fullPath));
            for (const ext of sidecarExts) {
              const candidate = path.join(dir, `${stem}${ext}`);
              if (fs.existsSync(candidate)) {
                detected = candidate;
                break;
              }
            }
            if (!detected && fs.existsSync(dir)) {
              const entries = fs.readdirSync(dir, { withFileTypes: true });
              detected = findFolderPosterFile(entries, dir) || '';
            }
          }
        } catch (_e) { /* ignore unreadable path */ }

        if (detected) {
          updDisk.run(detected, hasValidSelected ? curSelected : '', it.id);
          diskPostersRelinked += 1;
        }
      }
    } catch (_e) { /* non-fatal */ }
  });

  try {
    runRelinkTx();
  } catch (_txErr) { /* non-fatal */ }

  return {
    sectionsRelinked,
    itemsRelinked,
    diskPostersRelinked,
    announcementsRelinked,
    bannersRelinked,
    totalRelinked: sectionsRelinked + itemsRelinked + diskPostersRelinked + announcementsRelinked + bannersRelinked
  };
}

/**
 * Non-blocking batched poster/banner/announcement relinker:
 * Scans directories asynchronously, inspects items in small batches (yielding every 40 items),
 * and commits all updates in ONE SQLite transaction (skipping persist if nothing changed).
 */
async function relinkRestoredPostersInDbAsync(
  dbRef,
  primaryPostersDir,
  fallbackPostersDir,
  announcementsDir = activeAnnouncementsDir,
  bannersDir = activeBannersDir,
  options = {}
) {
  if (!dbRef) {
    return { sectionsRelinked: 0, itemsRelinked: 0, diskPostersRelinked: 0, bannersRelinked: 0, announcementsRelinked: 0, totalRelinked: 0 };
  }
  const batchSize = Math.max(10, Number(options.batchSize || 40));
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null;

  const buildDirMapAsync = async (dirs) => {
    const map = new Map();
    for (const dirPath of dirs) {
      if (!dirPath) continue;
      try {
        const ents = await fs.promises.readdir(dirPath, { withFileTypes: true });
        for (const ent of ents) {
          if (!ent.isFile()) continue;
          const lower = ent.name.toLowerCase();
          if (!map.has(lower)) map.set(lower, ent.name);
        }
      } catch (_e) { /* ignore missing dir */ }
    }
    return map;
  };

  const [posterMap, announcementMap, bannerMap] = await Promise.all([
    buildDirMapAsync([primaryPostersDir, fallbackPostersDir && fallbackPostersDir !== primaryPostersDir ? fallbackPostersDir : ''].filter(Boolean)),
    buildDirMapAsync([announcementsDir, ANNOUNCEMENTS_DIR !== announcementsDir ? ANNOUNCEMENTS_DIR : ''].filter(Boolean)),
    buildDirMapAsync([bannersDir, BANNERS_DIR !== bannersDir ? BANNERS_DIR : ''].filter(Boolean))
  ]);

  const sectionUpdates = [];
  const annUpdates = [];
  const bannerUpdates = [];
  const customPosterUpdates = [];
  const diskPosterUpdates = [];

  try {
    const secRows = dbRef.prepare("SELECT id, poster_path FROM sections WHERE poster_path IS NOT NULL AND poster_path != ''").all();
    for (const s of secRows) {
      const raw = String(s.poster_path || '').trim();
      const base = path.basename(raw.replace(/\\/g, '/').split(/[?#]/)[0]);
      const matched = posterMap.get(base.toLowerCase());
      if (matched && matched !== raw) sectionUpdates.push([matched, s.id]);
    }
  } catch (_e) { /* non-fatal */ }

  try {
    const annRows = dbRef.prepare("SELECT id, image_path FROM popup_announcements WHERE image_path IS NOT NULL AND image_path != ''").all();
    for (const a of annRows) {
      const raw = String(a.image_path || '').trim();
      if (/^https?:\/\//i.test(raw)) continue;
      const base = path.basename(raw.replace(/\\/g, '/').split(/[?#]/)[0]);
      const matched = announcementMap.get(base.toLowerCase());
      if (matched && matched !== raw) annUpdates.push([matched, a.id]);
    }
  } catch (_e) { /* non-fatal */ }

  try {
    const bannerRows = dbRef.prepare("SELECT id, image_path FROM promo_banner_slides WHERE image_path IS NOT NULL AND image_path != ''").all();
    for (const b of bannerRows) {
      const raw = String(b.image_path || '').trim();
      if (/^https?:\/\//i.test(raw)) continue;
      const base = path.basename(raw.replace(/\\/g, '/').split(/[?#]/)[0]);
      const matched = bannerMap.get(base.toLowerCase());
      if (matched && matched !== raw) bannerUpdates.push([matched, b.id]);
    }
  } catch (_e) { /* non-fatal */ }

  let itemRows = [];
  try {
    itemRows = dbRef.prepare(`
      SELECT id, item_type, full_path, custom_poster_path, disk_poster_path, selected_poster_path
      FROM library_items
      WHERE is_hidden = 0
    `).all();
  } catch (_e) { itemRows = []; }

  const sidecarExts = ['.jpg', '.jpeg', '.png', '.webp', '.gif'];
  const dirEntriesCache = new Map();
  const getDirEntriesCached = async (dirPath) => {
    if (dirEntriesCache.has(dirPath)) return dirEntriesCache.get(dirPath);
    try {
      const ents = await fs.promises.readdir(dirPath, { withFileTypes: true });
      dirEntriesCache.set(dirPath, ents);
      return ents;
    } catch (_e) {
      dirEntriesCache.set(dirPath, null);
      return null;
    }
  };
  const pathExistsAsync = async (p) => {
    if (!p) return false;
    try {
      await fs.promises.access(p);
      return true;
    } catch (_e) {
      return false;
    }
  };

  for (let i = 0; i < itemRows.length; i++) {
    const it = itemRows[i];
    if (it.custom_poster_path) {
      const rawCustom = String(it.custom_poster_path).trim();
      const base = path.basename(rawCustom.replace(/\\/g, '/').split(/[?#]/)[0]);
      const matched = posterMap.get(base.toLowerCase());
      if (matched && matched !== rawCustom) {
        customPosterUpdates.push([matched, it.id]);
      }
    }

    const fullPath = String(it.full_path || '').trim();
    if (fullPath) {
      const curSelected = String(it.selected_poster_path || '').trim();
      const curDisk = String(it.disk_poster_path || '').trim();
      const hasValidSelected = Boolean(curSelected && await pathExistsAsync(curSelected));
      const hasValidDisk = Boolean(curDisk && await pathExistsAsync(curDisk));
      if (hasValidSelected || hasValidDisk) {
        if (curSelected && !hasValidSelected && hasValidDisk) {
          diskPosterUpdates.push([curDisk, '', it.id]);
        }
      } else if (await pathExistsAsync(fullPath)) {
        let detected = '';
        try {
          if (it.item_type === 'folder') {
            const entries = await getDirEntriesCached(fullPath);
            if (entries) detected = findFolderPosterFile(entries, fullPath) || '';
          } else {
            const dir = path.dirname(fullPath);
            const stem = path.basename(fullPath, path.extname(fullPath));
            for (const ext of sidecarExts) {
              const candidate = path.join(dir, `${stem}${ext}`);
              if (await pathExistsAsync(candidate)) {
                detected = candidate;
                break;
              }
            }
            if (!detected) {
              const entries = await getDirEntriesCached(dir);
              if (entries) detected = findFolderPosterFile(entries, dir) || '';
            }
          }
        } catch (_e) { /* ignore unreadable path */ }
        if (detected) {
          diskPosterUpdates.push([detected, hasValidSelected ? curSelected : '', it.id]);
        }
      }
    }

    if ((i + 1) % batchSize === 0) {
      if (onProgress) onProgress({ processed: i + 1, total: itemRows.length });
      await new Promise((resolve) => setImmediate(resolve));
    }
  }

  const totalRelinked =
    sectionUpdates.length +
    customPosterUpdates.length +
    diskPosterUpdates.length +
    annUpdates.length +
    bannerUpdates.length;

  if (totalRelinked > 0) {
    try {
      const commitRelinkTx = dbRef.transaction(() => {
        if (sectionUpdates.length) {
          const updSec = dbRef.prepare('UPDATE sections SET poster_path = ? WHERE id = ?');
          for (const [val, id] of sectionUpdates) updSec.run(val, id);
        }
        if (annUpdates.length) {
          const updAnn = dbRef.prepare('UPDATE popup_announcements SET image_path = ? WHERE id = ?');
          for (const [val, id] of annUpdates) updAnn.run(val, id);
        }
        if (bannerUpdates.length) {
          const updBanner = dbRef.prepare('UPDATE promo_banner_slides SET image_path = ? WHERE id = ?');
          for (const [val, id] of bannerUpdates) updBanner.run(val, id);
        }
        if (customPosterUpdates.length) {
          const updCustom = dbRef.prepare('UPDATE library_items SET custom_poster_path = ? WHERE id = ?');
          for (const [val, id] of customPosterUpdates) updCustom.run(val, id);
        }
        if (diskPosterUpdates.length) {
          const updDisk = dbRef.prepare('UPDATE library_items SET disk_poster_path = ?, selected_poster_path = ? WHERE id = ?');
          for (const [d, s, id] of diskPosterUpdates) updDisk.run(d, s, id);
        }
      });
      commitRelinkTx();
    } catch (_txErr) { /* non-fatal */ }
  }

  return {
    sectionsRelinked: sectionUpdates.length,
    itemsRelinked: customPosterUpdates.length,
    diskPostersRelinked: diskPosterUpdates.length,
    announcementsRelinked: annUpdates.length,
    bannersRelinked: bannerUpdates.length,
    totalRelinked
  };
}

const syncProgressJobs = new Map();
function setSyncJobProgress(jobId, payload) {
  if (!jobId) return;
  const now = Date.now();
  const prev = syncProgressJobs.get(jobId) || {};
  syncProgressJobs.set(jobId, {
    jobId,
    stage: String(payload.stage || prev.stage || 'working'),
    percent: Math.max(0, Math.min(100, Number(payload.percent !== undefined ? payload.percent : (prev.percent || 0)))),
    processedSections: payload.processedSections !== undefined ? Number(payload.processedSections) : Number(prev.processedSections || 0),
    totalSections: payload.totalSections !== undefined ? Number(payload.totalSections) : Number(prev.totalSections || 0),
    currentSection: payload.currentSection !== undefined ? String(payload.currentSection || '') : String(prev.currentSection || ''),
    addedCount: payload.addedCount !== undefined ? Number(payload.addedCount) : Number(prev.addedCount || 0),
    updatedCount: payload.updatedCount !== undefined ? Number(payload.updatedCount) : Number(prev.updatedCount || 0),
    unchangedCount: payload.unchangedCount !== undefined ? Number(payload.unchangedCount) : Number(prev.unchangedCount || 0),
    removedCount: payload.removedCount !== undefined ? Number(payload.removedCount) : Number(prev.removedCount || 0),
    message: String(payload.message !== undefined ? payload.message : (prev.message || '')),
    done: payload.done !== undefined ? Boolean(payload.done) : Boolean(prev.done),
    error: payload.error !== undefined ? String(payload.error || '') : String(prev.error || ''),
    result: payload.result !== undefined ? payload.result : (prev.result || null),
    updatedAtMs: now
  });
  if (syncProgressJobs.size > 30) {
    for (const [k, v] of syncProgressJobs.entries()) {
      if (now - Number(v.updatedAtMs || 0) > 10 * 60 * 1000) syncProgressJobs.delete(k);
    }
  }
}

app.get('/api/admin/server/sync/progress/:jobId', requireAdminAuth, requirePermission('sections'), (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const jobId = String(req.params.jobId || '').trim().slice(0, 64);
  const job = syncProgressJobs.get(jobId);
  if (!job) {
    return res.status(404).json({ ok: false, error: 'لم يتم العثور على مهمة الفحص المطلوبة.' });
  }
  return res.json({ ok: true, ...job });
});

app.get('/api/admin/server/sync/status', requireAdminAuth, requirePermission('sections'), (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const activeJobId = serverRuntime.activeSyncJobId || '';
  const activeJob = activeJobId ? syncProgressJobs.get(activeJobId) : null;
  res.json({
    ok: true,
    inProgress: Boolean(serverRuntime.syncInProgress),
    activeJob: activeJob || null,
    lastSyncSummary: serverRuntime.lastSyncSummary || null
  });
});

app.post('/api/admin/server/sync-all', requireAdminAuth, requirePermission('sections'), async (req, res) => {
  if (serverRuntime.restoreInProgress) {
    return res.status(409).json({ error: 'لا يمكن تشغيل الفحص أثناء استعادة نسخة احتياطية.' });
  }
  const wantAsync = String(req.query?.async || '') === '1' || req.body?.async === true || String(req.headers['x-sync-async'] || '') === '1';
  const forceFullScan = String(req.query?.force || '') === '1' || req.body?.forceFullScan === true;

  if (wantAsync) {
    if (serverRuntime.syncInProgress && serverRuntime.activeSyncJobId) {
      const existingJob = syncProgressJobs.get(serverRuntime.activeSyncJobId);
      return res.status(202).json({
        ok: true,
        async: true,
        alreadyRunning: true,
        jobId: serverRuntime.activeSyncJobId,
        progress: existingJob || null
      });
    }
    const jobId = String(req.body?.jobId || `sync_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
    const actorName = req.adminUser.username;
    serverRuntime.syncInProgress = true;
    serverRuntime.activeSyncJobId = jobId;
    setSyncJobProgress(jobId, {
      stage: 'start',
      percent: 5,
      message: 'جاري تهيئة الفحص التدريجي للمكتبة في الخلفية...',
      done: false,
      error: '',
      result: null
    });

    setImmediate(async () => {
      try {
        try { syncLibraryPathsFromSections(); } catch (_e) { /* non-fatal */ }
        const summary = await syncAllAutoSectionsAsync(db, {
          logger,
          forceFullScan,
          shouldAbort: () => Boolean(serverRuntime.restoreInProgress),
          onProgress: (prog) => setSyncJobProgress(jobId, prog)
        });
        const hasChanges = Boolean(summary.changed || summary.addedCount > 0 || summary.updatedCount > 0 || summary.removedCount > 0 || forceFullScan);
        let relinked = { sectionsRelinked: 0, itemsRelinked: 0, diskPostersRelinked: 0, announcementsRelinked: 0, bannersRelinked: 0, totalRelinked: 0 };
        if (hasChanges) {
          setSyncJobProgress(jobId, { stage: 'relink', percent: 95, message: 'جاري فهرسة الصور والبوسترات وتحديث الكاش...' });
          relinked = await relinkRestoredPostersInDbAsync(db, activePostersDir, POSTERS_DIR);
        }
        invalidatePortalDataCaches({ bumpAssets: hasChanges });
        serverRuntime.lastSyncSummary = summary;
        logActivity(
          db,
          actorName,
          'مزامنة شاملة للأقسام',
          `تمت مزامنة ${summary.sectionsSynced} قسم (${summary.moviesIndexed || 0} فيلم، ${summary.foldersIndexed} مجلد، ${summary.filesIndexed} ملف — جديد: ${summary.addedCount}، محدّث: ${summary.updatedCount}، مطابق: ${summary.unchangedCount || 0})`
        );
        const finalPayload = { ok: true, summary, relinkedPosters: relinked, mediaRevision: mediaAssetRevision, cacheVersion: queryCacheVersion };
        setSyncJobProgress(jobId, {
          stage: 'done',
          percent: 100,
          processedSections: summary.sectionsSynced,
          totalSections: summary.totalSections || summary.sectionsSynced,
          addedCount: summary.addedCount,
          updatedCount: summary.updatedCount,
          unchangedCount: summary.unchangedCount || 0,
          removedCount: summary.removedCount,
          message: `اكتمل الفحص خلال ${summary.durationMs}ms — جديد: ${summary.addedCount}، محدّث: ${summary.updatedCount}، مطابق: ${summary.unchangedCount || 0}`,
          done: true,
          error: '',
          result: finalPayload
        });
      } catch (err) {
        const errMsg = err && err.message ? err.message : 'فشلت عملية فحص المكتبة.';
        logger.error('فشل الفحص الشامل في الخلفية', err, { actor: actorName });
        setSyncJobProgress(jobId, { stage: 'error', percent: 100, message: errMsg, done: true, error: errMsg });
      } finally {
        serverRuntime.syncInProgress = false;
        if (serverRuntime.activeSyncJobId === jobId) serverRuntime.activeSyncJobId = '';
      }
    });

    return res.status(202).json({ ok: true, async: true, jobId });
  }

  try { syncLibraryPathsFromSections(); } catch (_e) { /* non-fatal */ }
  const summary = await syncAllAutoSectionsAsync(db, { logger, forceFullScan });
  const hasChanges = Boolean(summary.changed || summary.addedCount > 0 || summary.updatedCount > 0 || summary.removedCount > 0 || forceFullScan);
  const relinked = hasChanges
    ? await relinkRestoredPostersInDbAsync(db, activePostersDir, POSTERS_DIR)
    : { sectionsRelinked: 0, itemsRelinked: 0, diskPostersRelinked: 0, announcementsRelinked: 0, bannersRelinked: 0, totalRelinked: 0 };
  serverRuntime.lastSyncSummary = summary;
  invalidatePortalDataCaches({ bumpAssets: hasChanges });
  logActivity(
    db,
    req.adminUser.username,
    'مزامنة شاملة للأقسام',
    `تمت مزامنة ${summary.sectionsSynced} قسم (${summary.moviesIndexed || 0} فيلم، ${summary.foldersIndexed} مجلد، ${summary.filesIndexed} ملف — جديد: ${summary.addedCount}، محدّث: ${summary.updatedCount}، مطابق: ${summary.unchangedCount || 0})`
  );
  res.json({ ok: true, summary, relinkedPosters: relinked, mediaRevision: mediaAssetRevision, cacheVersion: queryCacheVersion });
});

app.post('/api/admin/search/reindex', requireAdminAuth, requirePermission('sections'), (req, res) => {
  const stats = rebuildAllSearchIndexes(db, false);
  invalidateSearchCache();
  logActivity(db, req.adminUser.username, 'إعادة بناء فهرس البحث', `تمت فهرسة ${stats.indexedCount} عنصر خلال ${stats.durationMs}ms`);
  res.json({ ok: true, ...stats });
});

app.post('/api/admin/server/vacuum-db', requireAdminAuth, requirePermission('database'), (req, res) => {
  db.vacuum();
  logActivity(db, req.adminUser.username, 'ضغط وصيانة قاعدة البيانات', 'تم تنفيذ VACUUM وحفظ magazine.db');
  res.json({ ok: true, dbSizeFormatted: formatFileSize(fs.existsSync(activeDbPath) ? fs.statSync(activeDbPath).size : 0) });
});

// Database Backup (ZIP-Only) & Validated 5-Stage Restore APIs
app.get('/api/admin/database/backup', requireAdminAuth, requirePermission('database'), (req, res) => {
  try {
    const label = String(req.query?.label || '').trim();
    const includeImages = String(req.query?.includeImages || '1').trim() !== '0';
    const snap = createZipBackupSnapshot(db, activeBackupsDir, {
      postersDir: activePostersDir,
      uploadsDir: activeUploadsDir,
      announcementsDir: activeAnnouncementsDir,
      bannersDir: activeBannersDir,
      includeImages,
      label
    });
    const totalImgs = (snap.stats.secsImagesCount || 0) + (snap.stats.extsImagesCount || 0) + (snap.stats.announcementImagesCount || 0) + (snap.stats.bannerImagesCount || 0);
    logActivity(
      db,
      req.adminUser.username,
      'تصدير نسخة احتياطية ZIP',
      `${snap.name} (الأقسام: ${snap.stats.sectionsCount}، العناصر: ${snap.stats.itemsCount}، الإعلانات: ${snap.stats.popupAnnouncementsCount || 0}، البنرات: ${snap.stats.promoBannersCount || 0}، الإشعارات: ${snap.stats.notificationsCount || 0}، الصور: ${totalImgs})`
    );
    return res.download(snap.path, snap.name);
  } catch (err) {
    logger.error('فشل تصدير النسخة الاحتياطية ZIP', err, { actor: req.adminUser.username });
    return res.status(500).json({ error: err.message || 'تعذر إنشاء حزمة النسخ الاحتياطي ZIP.' });
  }
});

app.get('/api/admin/database/backup-zip', requireAdminAuth, requirePermission('database'), (req, res) => {
  try {
    const label = String(req.query?.label || '').trim();
    const includeImages = String(req.query?.includeImages || '1').trim() !== '0';
    const snap = createZipBackupSnapshot(db, activeBackupsDir, {
      postersDir: activePostersDir,
      uploadsDir: activeUploadsDir,
      announcementsDir: activeAnnouncementsDir,
      bannersDir: activeBannersDir,
      includeImages,
      label
    });
    const totalImgs = (snap.stats.secsImagesCount || 0) + (snap.stats.extsImagesCount || 0) + (snap.stats.announcementImagesCount || 0) + (snap.stats.bannerImagesCount || 0);
    logActivity(
      db,
      req.adminUser.username,
      'تصدير نسخة احتياطية ZIP',
      `${snap.name} (الأقسام: ${snap.stats.sectionsCount}، العناصر: ${snap.stats.itemsCount}، الإعلانات: ${snap.stats.popupAnnouncementsCount || 0}، البنرات: ${snap.stats.promoBannersCount || 0}، الإشعارات: ${snap.stats.notificationsCount || 0}، الصور: ${totalImgs})`
    );
    return res.download(snap.path, snap.name);
  } catch (err) {
    logger.error('فشل تصدير النسخة الاحتياطية ZIP', err, { actor: req.adminUser.username });
    return res.status(500).json({ error: err.message || 'تعذر إنشاء حزمة النسخ الاحتياطي ZIP.' });
  }
});

app.get('/api/admin/database/backups', requireAdminAuth, requirePermission('database'), (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const discovered = listDiscoveredBackupSnapshots();
  const snapshots = discovered.snapshots.map((s) => {
    const qs = [];
    if (s.sourceId && !s.isPrimaryDir) qs.push(`source=${encodeURIComponent(s.sourceId)}`);
    if (s.relPath && s.relPath !== s.name) qs.push(`rel=${encodeURIComponent(s.relPath)}`);
    const suffix = qs.length ? `?${qs.join('&')}` : '';
    return {
      ...s,
      sizeFormatted: formatFileSize(s.sizeBytes) || `${s.sizeBytes} B`,
      downloadUrl: `/api/admin/database/backups/${encodeURIComponent(s.name)}/download${suffix}`
    };
  });
  const dbSizeBytes = fs.existsSync(activeDbPath) ? fs.statSync(activeDbPath).size : 0;
  res.json({
    ok: true,
    formatPolicy: 'zip-only',
    rescanned: String(req.query?.rescan || '') === '1',
    dbPath: activeDbPath,
    dbSizeBytes,
    dbSizeFormatted: formatFileSize(dbSizeBytes) || '0 B',
    backupsDir: activeBackupsDir,
    scannedDirs: discovered.scannedDirs,
    postRestoreSyncStatus: serverRuntime.postRestoreSyncState,
    snapshots
  });
});

app.get('/api/admin/database/post-restore-sync/status', requireAdminAuth, requirePermission('database'), (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    ok: true,
    sync: serverRuntime.postRestoreSyncState
  });
});

app.post('/api/admin/database/backups', requireAdminAuth, requirePermission('database'), (req, res) => {
  try {
    const requestedFormat = String(req.body?.format || 'zip').trim().toLowerCase();
    if (requestedFormat && requestedFormat !== 'zip') {
      return res.status(400).json({ ok: false, error: 'صيغة .db لم تعد مدعومة — نظام النسخ الاحتياطي يولّد حزم .zip فقط.' });
    }
    const label = String(req.body?.label || 'manual').trim();
    const includeImages = req.body?.includeImages !== false;
    const snap = createZipBackupSnapshot(db, activeBackupsDir, {
      postersDir: activePostersDir,
      uploadsDir: activeUploadsDir,
      announcementsDir: activeAnnouncementsDir,
      bannersDir: activeBannersDir,
      includeImages,
      label
    });

    const totalImgs = (snap.stats.secsImagesCount || 0) + (snap.stats.extsImagesCount || 0) + (snap.stats.announcementImagesCount || 0) + (snap.stats.bannerImagesCount || 0);
    logActivity(
      db,
      req.adminUser.username,
      'إنشاء نسخة احتياطية ZIP',
      `${snap.name} (الأقسام: ${snap.stats.sectionsCount}، العناصر: ${snap.stats.itemsCount}، الصور: ${totalImgs})`
    );
    res.status(201).json({
      ok: true,
      snapshot: {
        ...snap,
        sizeFormatted: formatFileSize(snap.sizeBytes) || `${snap.sizeBytes} B`,
        downloadUrl: `/api/admin/database/backups/${encodeURIComponent(snap.name)}/download`
      }
    });
  } catch (err) {
    logger.error('فشل إنشاء النسخة الاحتياطية ZIP', err, { actor: req.adminUser.username });
    res.status(500).json({ error: err.message || 'تعذر إنشاء النسخة الاحتياطية ZIP.' });
  }
});

app.post('/api/admin/database/backups/zip', requireAdminAuth, requirePermission('database'), (req, res) => {
  try {
    const label = String(req.body?.label || '').trim();
    const includeImages = req.body?.includeImages !== false;
    const snap = createZipBackupSnapshot(db, activeBackupsDir, {
      postersDir: activePostersDir,
      uploadsDir: activeUploadsDir,
      announcementsDir: activeAnnouncementsDir,
      bannersDir: activeBannersDir,
      includeImages,
      label
    });
    const totalImgs = (snap.stats.secsImagesCount || 0) + (snap.stats.extsImagesCount || 0) + (snap.stats.announcementImagesCount || 0) + (snap.stats.bannerImagesCount || 0);
    logActivity(
      db,
      req.adminUser.username,
      'إنشاء نسخة احتياطية ZIP',
      `${snap.name} (الأقسام: ${snap.stats.sectionsCount}، العناصر: ${snap.stats.itemsCount}، الإعلانات: ${snap.stats.popupAnnouncementsCount || 0}، البنرات: ${snap.stats.promoBannersCount || 0}، الإشعارات: ${snap.stats.notificationsCount || 0}، الصور: ${totalImgs})`
    );
    res.status(201).json({
      ok: true,
      snapshot: {
        ...snap,
        sizeFormatted: formatFileSize(snap.sizeBytes) || `${snap.sizeBytes} B`,
        downloadUrl: `/api/admin/database/backups/${encodeURIComponent(snap.name)}/download`
      }
    });
  } catch (err) {
    logger.error('فشل إنشاء نسخة ZIP', err, { actor: req.adminUser.username });
    res.status(500).json({ error: err.message || 'تعذر إنشاء النسخة الاحتياطية ZIP.' });
  }
});

app.get('/api/admin/database/backups/:name/download', requireAdminAuth, requirePermission('database'), (req, res) => {
  const resolved = resolveSafeBackupPathInDirs(activeBackupsDir, req.params.name, {
    extraDirs: getBackupDiscoveryDirs(),
    sourceId: String(req.query?.source || '').trim(),
    relPath: String(req.query?.rel || '').trim(),
    includeSubdirs: true
  });
  const safePath = resolved ? resolved.fullPath : '';
  if (!safePath || !fs.existsSync(safePath)) {
    return res.status(404).json({ error: 'ملف النسخة الاحتياطية (ZIP) غير موجود.' });
  }
  logActivity(db, req.adminUser.username, 'تحميل نسخة احتياطية محفوظة', path.basename(safePath));
  return res.download(safePath, path.basename(safePath));
});

app.delete('/api/admin/database/backups/:name', requireAdminAuth, requirePermission('database'), (req, res) => {
  try {
    const result = deleteBackupSnapshot(activeBackupsDir, req.params.name, {
      extraDirs: getBackupDiscoveryDirs(),
      sourceId: String(req.query?.source || '').trim(),
      relPath: String(req.query?.rel || '').trim(),
      includeSubdirs: true
    });
    logActivity(db, req.adminUser.username, 'حذف نسخة احتياطية', result.name, 'warn');
    res.json(result);
  } catch (err) {
    res.status(404).json({ error: err.message });
  }
});

const rawBackupUploadMiddleware = express.raw({
  type: [
    'application/octet-stream',
    'application/zip',
    'application/x-zip-compressed',
    'application/x-zip',
    'binary/octet-stream'
  ],
  limit: '100mb'
});

const restoreProgressJobs = new Map();
function setRestoreJobProgress(jobId, payload) {
  if (!jobId) return;
  const now = Date.now();
  const prev = restoreProgressJobs.get(jobId) || {};
  restoreProgressJobs.set(jobId, {
    jobId,
    stage: String(payload.stage || prev.stage || 'working'),
    percent: Math.max(0, Math.min(100, Number(payload.percent !== undefined ? payload.percent : (prev.percent || 0)))),
    processed: payload.processed !== undefined ? Number(payload.processed) : (prev.processed !== undefined ? prev.processed : null),
    total: payload.total !== undefined ? Number(payload.total) : (prev.total !== undefined ? prev.total : null),
    currentFile: payload.currentFile !== undefined ? String(payload.currentFile || '') : String(prev.currentFile || ''),
    message: String(payload.message !== undefined ? payload.message : (prev.message || '')),
    done: payload.done !== undefined ? Boolean(payload.done) : Boolean(prev.done),
    error: payload.error !== undefined ? String(payload.error || '') : String(prev.error || ''),
    failedStage: payload.failedStage !== undefined ? String(payload.failedStage || '') : String(prev.failedStage || ''),
    stageLog: Array.isArray(payload.stageLog) ? payload.stageLog : (Array.isArray(prev.stageLog) ? prev.stageLog : []),
    stageTimingsMs: (payload.stageTimingsMs && typeof payload.stageTimingsMs === 'object') ? payload.stageTimingsMs : (prev.stageTimingsMs || {}),
    rolledBack: payload.rolledBack !== undefined ? Boolean(payload.rolledBack) : Boolean(prev.rolledBack),
    safetyBackupName: payload.safetyBackupName !== undefined ? String(payload.safetyBackupName || '') : String(prev.safetyBackupName || ''),
    result: payload.result !== undefined ? payload.result : (prev.result || null),
    ownerToken: payload.ownerToken !== undefined ? String(payload.ownerToken || '') : String(prev.ownerToken || ''),
    updatedAtMs: now
  });
  // Prune stale job entries (> 10 minutes) and cap map to 10 entries to bound memory
  if (restoreProgressJobs.size > 10) {
    for (const [k, v] of restoreProgressJobs.entries()) {
      if (k !== serverRuntime.activeRestoreJobId && (now - Number(v.updatedAtMs || 0) > 10 * 60 * 1000 || restoreProgressJobs.size > 10)) {
        restoreProgressJobs.delete(k);
      }
    }
  }
}

function updatePostRestoreSyncState(patch) {
  serverRuntime.postRestoreSyncState = {
    ...serverRuntime.postRestoreSyncState,
    ...patch
  };
  return serverRuntime.postRestoreSyncState;
}

function collectPostRestoreSyncTargets(dbRef) {
  const allSections = dbRef
    .prepare("SELECT * FROM sections WHERE content_mode != 'manual' ORDER BY CASE WHEN parent_id IS NULL THEN 0 ELSE 1 END, sort_order ASC, id ASC")
    .all();

  const libPathsBySec = new Map();
  try {
    const lpRows = dbRef.prepare('SELECT section_id, disk_path FROM library_paths WHERE is_enabled = 1 AND section_id IS NOT NULL').all();
    for (const lp of lpRows) {
      const sid = Number(lp.section_id || 0);
      const norm = normalizeDiskPath(lp.disk_path);
      if (!sid || !norm) continue;
      if (!libPathsBySec.has(sid)) libPathsBySec.set(sid, []);
      const arr = libPathsBySec.get(sid);
      if (!arr.some((p) => canonicalPathKey(p) === canonicalPathKey(norm))) arr.push(norm);
    }
  } catch (_lpErr) { /* non-fatal */ }

  const targets = [];
  for (const sec of allSections) {
    let paths = parseScanPaths(sec.scan_paths_json);
    if (paths.length === 0 && libPathsBySec.has(Number(sec.id))) {
      paths = libPathsBySec.get(Number(sec.id));
      try {
        const nextJson = JSON.stringify(paths);
        dbRef.prepare("UPDATE sections SET scan_paths_json = ?, updated_at = datetime('now') WHERE id = ?")
          .run(nextJson, sec.id);
        sec.scan_paths_json = nextJson;
      } catch (_e) { /* non-fatal */ }
    }
    if (paths.length === 0 && sec.parent_id) {
      const resolvedSub = resolveSubSectionDiskFolder(dbRef, sec);
      if (resolvedSub) {
        paths = [resolvedSub];
        try {
          const nextJson = JSON.stringify(paths);
          dbRef.prepare("UPDATE sections SET scan_paths_json = ?, updated_at = datetime('now') WHERE id = ?")
            .run(nextJson, sec.id);
          sec.scan_paths_json = nextJson;
        } catch (_e) { /* non-fatal */ }
      }
    }
    if (paths.length > 0) {
      targets.push(sec);
    }
  }
  return targets;
}

/**
 * Decoupled Post-Restore Background Job:
 * Runs strictly AFTER restore completes and releases the restore lock so slow/disconnected
 * disk drives, large media trees, poster relinking, or search reindexing NEVER block or
 * time out the restore request.
 */
function launchPostRestoreBackgroundJob(options = {}) {
  const jobId = String(options.jobId || `prs_${Date.now()}`);
  const actorUsername = String(options.actorUsername || 'admin');
  const startedAt = Date.now();

  setImmediate(async () => {
    if (!db || serverRuntime.restoreInProgress) return;
    const aggregate = {
      jobId,
      status: 'running',
      totalSections: 0,
      processedSections: 0,
      sectionsSynced: 0,
      moviesIndexed: 0,
      foldersIndexed: 0,
      filesIndexed: 0,
      subtitlesIndexed: 0,
      imagesIndexed: 0,
      addedCount: 0,
      updatedCount: 0,
      unchangedCount: 0,
      removedCount: 0,
      relinkedPathsCount: 0,
      relinkedPostersCount: 0,
      indexedSearchCount: 0,
      errors: [],
      errorDetails: [],
      startedAt: new Date(startedAt).toISOString(),
      finishedAt: ''
    };

    try {
      updatePostRestoreSyncState({
        active: true,
        status: 'running',
        jobId,
        startedAt: aggregate.startedAt,
        finishedAt: '',
        currentSection: '',
        message: 'جاري ربط مسارات المكتبة وفحص الأقراص في الخلفية...',
        error: ''
      });

      // 1. Reconcile library_paths from restored sections
      try { syncLibraryPathsFromSections(); } catch (_lpErr) { /* non-fatal */ }
      await new Promise((resolve) => setImmediate(resolve));
      if (!db || serverRuntime.restoreInProgress) return;

      // 2. Relink restored posters / announcements / banners asynchronously in small batches
      try {
        const relinkStats = await relinkRestoredPostersInDbAsync(
          db,
          activePostersDir,
          POSTERS_DIR,
          activeAnnouncementsDir,
          activeBannersDir,
          { batchSize: 40 }
        );
        aggregate.relinkedPostersCount = Number(relinkStats?.totalRelinked || 0);
      } catch (_relinkErr) { /* non-fatal */ }
      await new Promise((resolve) => setImmediate(resolve));
      if (!db || serverRuntime.restoreInProgress) return;

      // 3. Scan registered auto-sections one-by-one with event-loop yield after each
      const sections = collectPostRestoreSyncTargets(db);
      aggregate.totalSections = sections.length;
      updatePostRestoreSyncState({
        active: true,
        status: 'running',
        totalSections: sections.length,
        processedSections: 0,
        sectionsSynced: 0,
        message: sections.length > 0
          ? `جاري التحقق من الأقراص ومزامنة الملفات بعد الاستعادة (0 / ${sections.length})...`
          : 'جاري تحديث فهرس البحث بعد الاستعادة...'
      });

      let anyChanged = aggregate.relinkedPostersCount > 0;
      for (let i = 0; i < sections.length; i++) {
        if (!db || serverRuntime.restoreInProgress) return;
        const sec = sections[i];
        updatePostRestoreSyncState({
          active: true,
          status: 'running',
          processedSections: i,
          currentSection: sec.name,
          message: `جاري التحقق من الأقراص: «${sec.name}» (${i + 1} / ${sections.length})...`
        });
        try {
          const r = syncSection(db, sec, { logger, deferPersist: true });
          aggregate.processedSections += 1;
          if (r && !r.skipped) {
            aggregate.sectionsSynced += 1;
            aggregate.moviesIndexed += r.moviesIndexed || 0;
            aggregate.foldersIndexed += r.foldersIndexed || 0;
            aggregate.filesIndexed += r.filesIndexed || 0;
            aggregate.subtitlesIndexed += r.subtitlesIndexed || 0;
            aggregate.imagesIndexed += r.imagesIndexed || 0;
            aggregate.addedCount += r.addedCount || 0;
            aggregate.updatedCount += r.updatedCount || 0;
            aggregate.unchangedCount += r.unchangedCount || 0;
            aggregate.removedCount += r.removedCount || 0;
            aggregate.relinkedPathsCount += r.relinkedPathsCount || 0;
            if (r.changed || r.relinkedPathsCount > 0) anyChanged = true;
            if (r.errors && r.errors.length) aggregate.errors.push(...r.errors);
            if (r.errorDetails && r.errorDetails.length) aggregate.errorDetails.push(...r.errorDetails);
          }
        } catch (secErr) {
          aggregate.processedSections += 1;
          aggregate.errors.push(secErr?.message || `خطأ في فحص القسم ${sec.name}`);
        }
        updatePostRestoreSyncState({
          processedSections: aggregate.processedSections,
          sectionsSynced: aggregate.sectionsSynced,
          addedCount: aggregate.addedCount,
          updatedCount: aggregate.updatedCount,
          unchangedCount: aggregate.unchangedCount,
          removedCount: aggregate.removedCount,
          relinkedPathsCount: aggregate.relinkedPathsCount
        });
        await new Promise((resolve) => setImmediate(resolve));
      }

      if (!db || serverRuntime.restoreInProgress) return;

      // 4. If disk sync added/updated items, relink any newly discovered posters once more
      if (aggregate.addedCount > 0 || aggregate.updatedCount > 0) {
        try {
          const extraRelink = await relinkRestoredPostersInDbAsync(
            db,
            activePostersDir,
            POSTERS_DIR,
            activeAnnouncementsDir,
            activeBannersDir,
            { batchSize: 40 }
          );
          aggregate.relinkedPostersCount += Number(extraRelink?.totalRelinked || 0);
        } catch (_e) { /* non-fatal */ }
      }

      // 5. Rebuild search index & flush caches/DB in background
      try {
        const idxStats = rebuildAllSearchIndexes(db, false);
        aggregate.indexedSearchCount = Number(idxStats?.indexedCount || 0);
      } catch (_idxErr) { /* non-fatal */ }

      try {
        bumpMediaAssetRevision();
        invalidateQueryCache();
        invalidateSearchCache();
        clearImageMetaCache();
        if (anyChanged || aggregate.indexedSearchCount > 0) {
          db.persist(true);
        }
      } catch (_flushErr) { /* non-fatal */ }

      const doneAt = new Date().toISOString();
      aggregate.status = 'completed';
      aggregate.finishedAt = doneAt;
      aggregate.durationMs = Date.now() - startedAt;

      const relinkPart = aggregate.relinkedPathsCount > 0 ? `، مسارات مُصلَحة: ${aggregate.relinkedPathsCount}` : '';
      const doneMsg = sections.length > 0
        ? `مكتمل — تم التحقق من ${aggregate.sectionsSynced} قسم على الأقراص (جديد: ${aggregate.addedCount}، محدّث: ${aggregate.updatedCount}${relinkPart})`
        : 'مكتمل — تم تحديث الصور وفهرس البحث (لا توجد مسارات أقراص مسجلة للمزامنة).';

      updatePostRestoreSyncState({
        active: false,
        status: 'completed',
        currentSection: '',
        finishedAt: doneAt,
        message: doneMsg,
        error: ''
      });
      serverRuntime.lastSyncSummary = { ...aggregate };
      try { logActivity(db, actorUsername, 'مزامنة الأقراص بعد الاستعادة', doneMsg); } catch (_e) { /* ignore */ }
      try { chatEngine.broadcastSystemEvent('library:post_restore_synced', { sync: serverRuntime.postRestoreSyncState }); } catch (_e) { /* ignore */ }
    } catch (err) {
      updatePostRestoreSyncState({
        active: false,
        status: 'error',
        finishedAt: new Date().toISOString(),
        error: err?.message || 'تعذر إكمال مزامنة الأقراص بعد الاستعادة',
        message: `تعذر إكمال التحقق من الأقراص: ${err?.message || 'خطأ غير متوقع'}`
      });
      logger.error('فشل مهمة المزامنة الخلفية بعد الاستعادة', err, { actor: actorUsername, jobId });
    }
  });
}

app.get('/api/admin/database/restore/progress/:jobId', (req, res) => {
  const jobId = String(req.params.jobId || '').trim().slice(0, 64);
  const status = restoreProgressJobs.get(jobId);
  const { token } = extractTokenInfo(req);

  // Allow polling safely even while magazine.db is frozen or freshly swapped by matching the restore owner's token
  const matchesActiveOwner = Boolean(
    token && (
      (status && status.ownerToken && token === status.ownerToken) ||
      (serverRuntime.activeRestoreToken && token === serverRuntime.activeRestoreToken)
    )
  );

  if (!matchesActiveOwner) {
    if (serverRuntime.restoreInProgress || (db && typeof db.isRestoreFrozen === 'function' && db.isRestoreFrozen())) {
      return res.status(401).json({ error: 'UNAUTHORIZED', message: 'يرجى تسجيل الدخول لمتابعة حالة الاستعادة.' });
    }
    const user = validateAdminSession(db, token);
    if (!user) {
      return res.status(401).json({ error: 'UNAUTHORIZED', message: 'انتهت جلسة الدخول. يرجى تسجيل الدخول مجدداً.' });
    }
    if (!canAccessAdminPanel(user) || !hasPermission(user, 'database')) {
      return res.status(403).json({ error: 'FORBIDDEN', message: 'ليست لديك صلاحية متابعة الاستعادة.' });
    }
  }

  res.setHeader('Cache-Control', 'no-store');
  if (!status) {
    return res.json({ jobId, stage: 'pending', percent: 5, processed: null, total: null, currentFile: '', message: 'جاري تهيئة عملية الاستعادة...', done: false, error: '', failedStage: '', stageLog: [], stageTimingsMs: {}, rolledBack: false, result: null });
  }
  const { ownerToken: _omitOwner, ...publicStatus } = status;
  res.json(publicStatus);
});

const RESTORE_OUTER_SAFETY_TIMEOUT_MS = 190000;
const DISALLOWED_DB_UPLOAD_RE = /\.(db|sqlite|sqlite3|bak)$/i;

app.post('/api/admin/database/restore', requireAdminAuth, requirePermission('database'), rawBackupUploadMiddleware, async (req, res) => {
  if (serverRuntime.restoreInProgress) {
    return res.status(409).json({ error: 'توجد عملية استعادة جارية حالياً، يرجى الانتظار حتى اكتمالها.' });
  }

  const wantAsync = String(req.query?.async || '') === '1'
    || String(req.headers['x-restore-async'] || '') === '1'
    || req.body?.async === true;
  const generatedJobId = `rst_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const rawJobId = String(req.headers['x-restore-job-id'] || req.body?.jobId || (wantAsync ? generatedJobId : '')).trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
  const callerToken = String(req.adminToken || '');
  const actorUsername = String(req.adminUser?.username || 'admin');

  const rejectPreValidation = (msg) => {
    if (rawJobId) {
      setRestoreJobProgress(rawJobId, {
        stage: 'error',
        failedStage: 'validation',
        percent: 10,
        message: msg,
        done: true,
        error: msg,
        ownerToken: callerToken
      });
    }
    return res.status(400).json({ ok: false, error: msg, failedStage: 'validation' });
  };

  // Pre-validate ZIP-only restore input BEFORE freezing magazine.db or returning 202
  let restoreSource = null;
  if (Buffer.isBuffer(req.body) && req.body.length > 0) {
    let fileName = 'uploaded-backup.zip';
    const rawHdr = String(req.headers['x-backup-file-name'] || '').trim();
    if (rawHdr) {
      try { fileName = decodeURIComponent(rawHdr); } catch (_e) { fileName = rawHdr; }
    }
    if (DISALLOWED_DB_UPLOAD_RE.test(fileName)) {
      return rejectPreValidation('صيغة .db لم تعد مدعومة — نظام الاستعادة يعتمد حزم .zip فقط.');
    }
    if (path.extname(fileName) && !/\.zip$/i.test(fileName)) {
      return rejectPreValidation('صيغة الملف غير مدعومة — يرجى رفع حزمة نسخة احتياطية بصيغة .zip فقط.');
    }
    if (req.body.length > 100 * 1024 * 1024) {
      return rejectPreValidation('حجم ملف النسخة الاحتياطية يتجاوز الحد المسموح (100MB).');
    }
    if (req.body.length < 4 || req.body[0] !== 0x50 || req.body[1] !== 0x4b) {
      return rejectPreValidation('الملف المرفوع ليس أرشيف ZIP صالحاً — نظام الاستعادة يقبل حزم .zip فقط.');
    }
    restoreSource = { kind: 'buffer', buffer: req.body, fileName };
  } else {
    const backupName = String(req.body?.backupName || '').trim();
    const backupSourceId = String(req.body?.sourceId || '').trim();
    const backupRelPath = String(req.body?.relPath || '').trim();
    const backupBase64 = String(req.body?.backupBase64 || '').trim();
    const fileName = String(req.body?.fileName || 'uploaded-backup.zip').trim();
    if (backupName) {
      if (DISALLOWED_DB_UPLOAD_RE.test(backupName) || !/\.zip$/i.test(backupName)) {
        return rejectPreValidation('صيغة .db لم تعد مدعومة — يرجى اختيار نسخة احتياطية بصيغة .zip فقط.');
      }
      restoreSource = { kind: 'snapshot', backupName, sourceId: backupSourceId, relPath: backupRelPath };
    } else if (backupBase64) {
      if (DISALLOWED_DB_UPLOAD_RE.test(fileName)) {
        return rejectPreValidation('صيغة .db لم تعد مدعومة — نظام الاستعادة يعتمد حزم .zip فقط.');
      }
      if (path.extname(fileName) && !/\.zip$/i.test(fileName)) {
        return rejectPreValidation('صيغة الملف غير مدعومة — يرجى رفع حزمة نسخة احتياطية بصيغة .zip فقط.');
      }
      const cleaned = backupBase64.replace(/^data:[^;]+;base64,/, '').replace(/\s+/g, '');
      const buf = Buffer.from(cleaned, 'base64');
      if (buf.length > 100 * 1024 * 1024) {
        return rejectPreValidation('حجم ملف النسخة الاحتياطية يتجاوز الحد المسموح (100MB).');
      }
      if (buf.length < 4 || buf[0] !== 0x50 || buf[1] !== 0x4b) {
        return rejectPreValidation('الملف المرفوع ليس أرشيف ZIP صالحاً — نظام الاستعادة يقبل حزم .zip فقط.');
      }
      restoreSource = { kind: 'buffer', buffer: buf, fileName };
    } else {
      return rejectPreValidation('يرجى تحديد نسخة محفوظة (.zip) أو رفع حزمة نسخة احتياطية بصيغة .zip للاستعادة.');
    }
  }

  let lastProgress = { percent: 8, processed: null, total: null, stage: 'start', stageLog: [], stageTimingsMs: {} };
  const onProgress = (prog) => {
    if (prog && prog.percent !== undefined) lastProgress.percent = prog.percent;
    if (prog && prog.processed !== undefined) lastProgress.processed = prog.processed;
    if (prog && prog.total !== undefined) lastProgress.total = prog.total;
    if (prog && prog.stage) lastProgress.stage = prog.stage;
    if (prog && Array.isArray(prog.stageLog)) lastProgress.stageLog = prog.stageLog;
    if (prog && prog.stageTimingsMs) lastProgress.stageTimingsMs = prog.stageTimingsMs;
    if (rawJobId) setRestoreJobProgress(rawJobId, { ...prog, ownerToken: callerToken });
  };

  // Snapshot active admin session so replacing magazine.db never drops the admin's session mid-restore
  let savedSessionRow = null;
  try {
    if (callerToken && db) {
      savedSessionRow = db.prepare('SELECT * FROM admin_sessions WHERE token = ?').get(callerToken) || null;
    }
  } catch (_sessErr) { /* non-fatal */ }

  // Freeze reads/writes on magazine.db and pause periodic auto-scan during core swap only
  const previousScanTimerActive = Boolean(serverRuntime.scanTimer);
  if (serverRuntime.scanTimer) {
    clearInterval(serverRuntime.scanTimer);
    serverRuntime.scanTimer = null;
  }
  serverRuntime.restoreInProgress = true;
  serverRuntime.activeRestoreJobId = rawJobId;
  serverRuntime.activeRestoreToken = callerToken;
  if (db && typeof db.beginRestoreFreeze === 'function') {
    db.beginRestoreFreeze('جاري استعادة النسخة الاحتياطية...');
  }
  if (rawJobId) {
    setRestoreJobProgress(rawJobId, {
      stage: 'start',
      percent: 5,
      processed: null,
      total: null,
      message: 'استلام حزمة ZIP وتجميد قاعدة البيانات بأمان...',
      done: false,
      error: '',
      failedStage: '',
      stageLog: [],
      stageTimingsMs: {},
      rolledBack: false,
      result: null,
      ownerToken: callerToken
    });
  }

  let pendingPostRestoreContinuation = null;

  const executeRestorePipeline = async () => {
    let watchdogTimer = null;
    const timeoutPromise = new Promise((_resolve, reject) => {
      watchdogTimer = setTimeout(() => {
        const timeoutErr = new Error(`انتهت المهلة القصوى لاستعادة النسخة الاحتياطية في المرحلة (${lastProgress.stage}) — تم إيقاف العملية بأمان.`);
        timeoutErr.failedStage = lastProgress.stage || 'unknown';
        timeoutErr.stageLog = lastProgress.stageLog || [];
        reject(timeoutErr);
      }, RESTORE_OUTER_SAFETY_TIMEOUT_MS);
    });

    const coreWork = async () => {
      const restoreOpts = {
        postersDir: activePostersDir,
        uploadsDir: activeUploadsDir,
        announcementsDir: activeAnnouncementsDir,
        bannersDir: activeBannersDir,
        avatarsDir: AVATARS_DIR,
        extraDirs: getBackupDiscoveryDirs(),
        sourceId: restoreSource.sourceId || '',
        relPath: restoreSource.relPath || '',
        includeSubdirs: true,
        logger,
        onProgress
      };
      let result;
      if (restoreSource.kind === 'buffer') {
        result = await restoreBackupBufferAsync(db, activeBackupsDir, restoreSource.buffer, restoreSource.fileName, restoreOpts);
      } else {
        result = await restoreBackupSnapshotAsync(db, activeBackupsDir, restoreSource.backupName, restoreOpts);
      }

      // Preserve active admin session if the restored magazine.db did not include today's session token
      let sessionReinserted = false;
      if (savedSessionRow && callerToken && db) {
        try {
          const stillExists = db.prepare('SELECT token FROM admin_sessions WHERE token = ?').get(callerToken);
          if (!stillExists) {
            let targetUser = db.prepare('SELECT id FROM admin_users WHERE id = ? AND is_active = 1').get(savedSessionRow.user_id);
            if (!targetUser) {
              targetUser = db.prepare("SELECT id FROM admin_users WHERE is_active = 1 ORDER BY CASE WHEN role = 'admin' THEN 0 ELSE 1 END, id ASC LIMIT 1").get();
            }
            if (targetUser) {
              db.prepare(`
                INSERT OR REPLACE INTO admin_sessions (token, session_id, user_id, remember, ip_address, user_agent, created_at_ms, last_active_at_ms, expires_at_ms)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
              `).run(
                savedSessionRow.token,
                savedSessionRow.session_id || '',
                targetUser.id,
                savedSessionRow.remember ? 1 : 0,
                savedSessionRow.ip_address || '',
                savedSessionRow.user_agent || '',
                Number(savedSessionRow.created_at_ms || Date.now()),
                Date.now(),
                Number(savedSessionRow.expires_at_ms || (Date.now() + 7 * 24 * 60 * 60 * 1000))
              );
              sessionReinserted = true;
            }
          }
        } catch (_preserveSessErr) { /* non-fatal */ }
      }

      // Bust in-memory caches immediately (zero disk scans or heavy sync inside restore!)
      const mediaRev = bumpMediaAssetRevision();
      try { invalidateQueryCache(); } catch (_qCacheErr) { /* non-fatal */ }
      try { invalidateSearchCache(); } catch (_sCacheErr) { /* non-fatal */ }
      try { clearImageMetaCache(); } catch (_imgCacheErr) { /* non-fatal */ }
      try { clearAllScanErrors(db); } catch (_scanCacheErr) { /* non-fatal */ }

      const liveItemsCount = Number(db.prepare('SELECT COUNT(*) AS c FROM library_items WHERE is_hidden = 0').get()?.c || 0);
      const verifiedSections = Number(result.sectionsCount || result.sectionsImported || 0);
      const verifiedRootSections = Number(result.rootSectionsCount ?? verifiedSections);
      const verifiedSubSections = Number(result.subSectionsCount || 0);
      const verifiedItems = Math.max(
        Number(result.itemsCount || ((result.itemsImported || 0) + (result.extensionsImported || 0))),
        liveItemsCount
      );
      const verifiedImages = Number(result.imagesRestored || 0);
      const orphanItemsCount = Number(result.orphanItemsCount || 0);

      const orphanWarning = String(result.orphanWarning || (orphanItemsCount > 0 ? `تنبيه: تم وضع ${orphanItemsCount} عنصر يتيم في «محتوى مستعاد».` : ''));
      const summaryText = result.message || `تمت الاستعادة: ${verifiedSections} قسم (${verifiedRootSections} رئيسي، ${verifiedSubSections} فرعي)، ${verifiedItems} عنصر، ${verifiedImages} صورة${orphanWarning ? ` — ${orphanWarning}` : ''}`;
      const safetyTag = result.safetyBackupName
        ? ` (نسخة أمان ZIP${result.safetyBackupReused ? ' محفوظة مسبقاً' : ' تلقائية'}: ${result.safetyBackupName})`
        : '';

      logActivity(
        db,
        actorUsername,
        'استعادة النسخة الاحتياطية',
        `${summaryText} — المصدر: ${result.restoredFrom}${safetyTag}`,
        'warn'
      );
      if (sessionReinserted) {
        try { db.persist(true); } catch (_persistErr) { /* non-fatal */ }
      }

      // Queue ALL disk scanning, library sync, poster relinking, and search index rebuilding as an async Background Job
      // executed strictly AFTER releaseRestoreLock() so the restore response returns immediately!
      const bgJobId = rawJobId ? `prs_${rawJobId}` : `prs_${Date.now()}`;
      const queuedSyncState = updatePostRestoreSyncState({
        active: true,
        status: 'queued',
        jobId: bgJobId,
        startedAt: new Date().toISOString(),
        finishedAt: '',
        totalSections: 0,
        processedSections: 0,
        sectionsSynced: 0,
        currentSection: '',
        addedCount: 0,
        updatedCount: 0,
        unchangedCount: 0,
        removedCount: 0,
        relinkedPathsCount: 0,
        message: 'تمت الاستعادة — جاري تشغيل مزامنة الأقراص وتحديث الصور وفهرس البحث في الخلفية...',
        error: ''
      });
      pendingPostRestoreContinuation = () => {
        launchPostRestoreBackgroundJob({ jobId: bgJobId, actorUsername });
      };

      const finalResponse = {
        ok: true,
        ...result,
        sectionsCount: verifiedSections,
        rootSectionsCount: verifiedRootSections,
        subSectionsCount: verifiedSubSections,
        itemsCount: verifiedItems,
        imagesRestored: verifiedImages,
        relinkedPostersCount: 0,
        postRestoreSync: queuedSyncState,
        postRestoreSyncStatus: queuedSyncState,
        mediaRevision: mediaRev,
        announcementImagesRestored: Number(result.announcementImagesRestored || 0),
        bannerImagesRestored: Number(result.bannerImagesRestored || 0),
        popupAnnouncementsCount: Number(result.popupAnnouncementsCount || 0),
        promoBannersCount: Number(result.promoBannersCount || 0),
        notificationsCount: Number(result.notificationsCount || 0),
        notificationStats: result.notificationStats || null,
        orphanItemsCount,
        orphanWarning,
        stageLog: Array.isArray(result.stageLog) ? result.stageLog : lastProgress.stageLog,
        stageTimingsMs: result.stageTimingsMs || lastProgress.stageTimingsMs || {},
        message: summaryText,
        sizeFormatted: formatFileSize(result.sizeBytes) || `${result.sizeBytes} B`
      };

      if (rawJobId) {
        setRestoreJobProgress(rawJobId, {
          stage: 'done',
          percent: 100,
          processed: lastProgress.total !== null ? lastProgress.total : verifiedImages,
          total: lastProgress.total !== null ? lastProgress.total : verifiedImages,
          message: summaryText,
          done: true,
          error: '',
          failedStage: '',
          stageLog: finalResponse.stageLog,
          stageTimingsMs: finalResponse.stageTimingsMs,
          rolledBack: false,
          safetyBackupName: String(result.safetyBackupName || ''),
          result: finalResponse,
          ownerToken: callerToken
        });
      }
      try {
        chatEngine.broadcastSystemEvent('notifications:restored', {
          restoredAt: Date.now(),
          mediaRevision: mediaRev,
          notificationStats: result.notificationStats || null
        });
      } catch (_wsErr) { /* non-fatal */ }

      return finalResponse;
    };

    try {
      return await Promise.race([coreWork(), timeoutPromise]);
    } finally {
      if (watchdogTimer) clearTimeout(watchdogTimer);
    }
  };

  const releaseRestoreLock = () => {
    if (db && typeof db.endRestoreFreeze === 'function') {
      db.endRestoreFreeze();
    }
    serverRuntime.restoreInProgress = false;
    serverRuntime.activeRestoreJobId = '';
    serverRuntime.activeRestoreToken = '';
    if (previousScanTimerActive && db) {
      try {
        const savedMins = Number.parseInt(getSetting(db, 'auto_scan_interval_minutes', '0'), 10) || 0;
        configurePeriodicScan(savedMins);
      } catch (_timerErr) { /* non-fatal */ }
    }
    if (typeof pendingPostRestoreContinuation === 'function') {
      const nextFn = pendingPostRestoreContinuation;
      pendingPostRestoreContinuation = null;
      nextFn();
    }
  };

  if (wantAsync) {
    res.setHeader('Cache-Control', 'no-store');
    res.status(202).json({ ok: true, async: true, jobId: rawJobId });
    setImmediate(async () => {
      try {
        await executeRestorePipeline();
      } catch (err) {
        const errMsg = err && err.message ? err.message : 'فشل استعادة النسخة الاحتياطية.';
        const failedStage = String(err?.failedStage || err?.stage || lastProgress.stage || '');
        const stageLog = Array.isArray(err?.stageLog) ? err.stageLog : lastProgress.stageLog;
        const rolledBack = Boolean(err?.rolledBack);
        const safetyBackupName = String(err?.safetyBackupName || '');
        if (rawJobId) {
          setRestoreJobProgress(rawJobId, {
            stage: 'error',
            failedStage,
            stageLog,
            stageTimingsMs: err?.stageTimingsMs || lastProgress.stageTimingsMs || {},
            rolledBack,
            safetyBackupName,
            percent: Math.max(5, Math.min(99, Number(lastProgress.percent || 65))),
            processed: lastProgress.processed,
            total: lastProgress.total,
            message: errMsg,
            done: true,
            error: errMsg,
            result: null,
            ownerToken: callerToken
          });
        }
        logger.error('فشل استعادة النسخة الاحتياطية (خلفي)', err, {
          actor: actorUsername,
          failedStage,
          rolledBack,
          safetyBackupName
        });
      } finally {
        releaseRestoreLock();
      }
    });
    return;
  }

  try {
    const finalResponse = await executeRestorePipeline();
    res.setHeader('Cache-Control', 'no-store');
    return res.json(finalResponse);
  } catch (err) {
    const errMsg = err && err.message ? err.message : 'فشل استعادة النسخة الاحتياطية.';
    const failedStage = String(err?.failedStage || err?.stage || lastProgress.stage || '');
    const stageLog = Array.isArray(err?.stageLog) ? err.stageLog : lastProgress.stageLog;
    const rolledBack = Boolean(err?.rolledBack);
    const safetyBackupName = String(err?.safetyBackupName || '');
    if (rawJobId) {
      setRestoreJobProgress(rawJobId, {
        stage: 'error',
        failedStage,
        stageLog,
        stageTimingsMs: err?.stageTimingsMs || lastProgress.stageTimingsMs || {},
        rolledBack,
        safetyBackupName,
        percent: Math.max(5, Math.min(99, Number(lastProgress.percent || 65))),
        processed: lastProgress.processed,
        total: lastProgress.total,
        message: errMsg,
        done: true,
        error: errMsg,
        result: null,
        ownerToken: callerToken
      });
    }
    logger.error('فشل استعادة النسخة الاحتياطية', err, {
      actor: actorUsername,
      failedStage,
      rolledBack,
      safetyBackupName
    });
    return res.status(400).json({
      ok: false,
      error: errMsg,
      failedStage,
      stageLog,
      rolledBack,
      safetyBackupName
    });
  } finally {
    releaseRestoreLock();
  }
});

// Windows Drives & Directory Browser (RBAC paths permission + realpath symlink & sensitive-dir confinement)
app.post('/api/admin/fs/browse', requireAdminAuth, requirePermission('paths'), (req, res) => {
  const rawPath = String(req.body?.path || '').trim();
  if (!rawPath) {
    return res.json({
      mode: 'drives',
      currentPath: '',
      parentPath: '',
      drives: listAvailableDrives(DEFAULT_LIBRARY_DIR),
      entries: []
    });
  }

  const protectedDirs = getProtectedServerDirs();
  const norm = normalizeDiskPath(rawPath);
  if (!norm || isBlockedSystemPath(norm) || !isWithinAllowedEnvRoots(norm) || isSensitiveServerFile(norm, protectedDirs)) {
    return res.status(403).json({ error: 'الوصول لهذا المسار محظور لحماية النظام.' });
  }
  if (!fs.existsSync(norm)) {
    return res.status(404).json({ error: 'المسار غير موجود على القرص.' });
  }
  const realNorm = normalizeDiskPath(resolveRealPathSafe(norm) || norm);
  if (!realNorm || isBlockedSystemPath(realNorm) || !isWithinAllowedEnvRoots(realNorm) || isSensitiveServerFile(realNorm, protectedDirs)) {
    return res.status(403).json({ error: 'الوصول لهذا المسار أو الرابط الرمزي محظور لحماية النظام.' });
  }

  try {
    const stat = fs.statSync(realNorm);
    if (!stat.isDirectory()) return res.status(400).json({ error: 'المسار المحدد ليس مجلداً.' });

    const dirents = fs.readdirSync(realNorm, { withFileTypes: true });
    const entries = [];
    for (const d of dirents) {
      if (shouldIgnoreEntry(d.name)) continue;
      const full = normalizeDiskPath(path.join(realNorm, d.name));
      const realFull = normalizeDiskPath(resolveRealPathSafe(full) || full);
      if (
        isBlockedSystemPath(full) ||
        isBlockedSystemPath(realFull) ||
        isSensitiveServerFile(full, protectedDirs) ||
        isSensitiveServerFile(realFull, protectedDirs)
      ) {
        continue;
      }
      if (d.isDirectory()) {
        entries.push({ name: d.name, path: full, isDirectory: true, sizeFormatted: '' });
      } else if (d.isFile()) {
        let sz = 0;
        try { sz = fs.statSync(realFull).size; } catch (_e) { /* ignore */ }
        entries.push({ name: d.name, path: full, isDirectory: false, sizeFormatted: formatFileSize(sz) });
      }
    }
    entries.sort((a, b) => (a.isDirectory === b.isDirectory ? naturalCompare(a.name, b.name) : a.isDirectory ? -1 : 1));

    const parent = path.dirname(realNorm);
    return res.json({
      mode: 'dir',
      currentPath: realNorm,
      parentPath: parent !== realNorm ? parent : '',
      drives: listAvailableDrives(DEFAULT_LIBRARY_DIR),
      entries: entries.slice(0, 300)
    });
  } catch (err) {
    return res.status(500).json({ error: `تعذر قراءة المجلد: ${err.message}` });
  }
});

app.post('/api/admin/fs/verify', requireAdminAuth, requirePermission('paths'), (req, res) => {
  const protectedDirs = getProtectedServerDirs();
  const norm = normalizeDiskPath(req.body?.path || '');
  if (!norm) return res.status(400).json({ ok: false, error: 'أدخل المسار أولاً.' });
  if (isBlockedSystemPath(norm) || !isWithinAllowedEnvRoots(norm) || isSensitiveServerFile(norm, protectedDirs)) {
    return res.status(403).json({ ok: false, error: 'مسار غير مسموح به.' });
  }
  if (!fs.existsSync(norm)) return res.json({ ok: false, exists: false, error: 'المسار غير موجود على القرص.' });
  const realNorm = normalizeDiskPath(resolveRealPathSafe(norm) || norm);
  if (!realNorm || isBlockedSystemPath(realNorm) || !isWithinAllowedEnvRoots(realNorm) || isSensitiveServerFile(realNorm, protectedDirs)) {
    return res.status(403).json({ ok: false, error: 'مسار أو رابط رمزي غير مسموح به.' });
  }
  const stat = fs.statSync(realNorm);
  res.json({
    ok: true,
    exists: true,
    isDirectory: stat.isDirectory(),
    isFile: stat.isFile(),
    sizeFormatted: stat.isFile() ? formatFileSize(stat.size) : '',
    normalizedPath: realNorm,
    suggestedName: cleanDisplayTitle(path.basename(realNorm), stat.isDirectory())
  });
});

// ============================================================================
// 12. Admin Sections Manager APIs (/admin/sections)
// ============================================================================
app.get('/api/admin/sections/permissions-options', requireAdminAuth, (_req, res) => {
  const users = db.prepare(
    'SELECT id, username, display_name, role, is_active FROM admin_users WHERE is_active = 1 ORDER BY id ASC'
  ).all().map((u) => ({
    id: u.id,
    username: u.username,
    displayName: u.display_name || u.username,
    role: u.role
  }));
  res.json({
    roles: Object.keys(ROLE_PERMISSIONS),
    permissions: ALL_PERMISSION_KEYS,
    users
  });
});

function buildLightweightSectionOptions() {
  const rows = db.prepare(`
    SELECT id, parent_id, name, section_type, scan_paths_json, is_hidden, sort_order
    FROM sections
    ORDER BY parent_id IS NOT NULL ASC, sort_order ASC, id ASC
  `).all();
  const childrenMap = new Map();
  for (const r of rows) {
    const key = r.parent_id ? Number(r.parent_id) : 0;
    if (!childrenMap.has(key)) childrenMap.set(key, []);
    childrenMap.get(key).push(r);
  }
  const makeSlug = (r) => {
    const base = String(r.name || '')
      .trim()
      .toLowerCase()
      .replace(/[^\u0600-\u06FFa-z0-9\s_-]+/g, '')
      .replace(/\s+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '');
    return base ? `${base}-${r.id}` : `section-${r.id}`;
  };
  const ordered = [];
  const visited = new Set();
  const walk = (parentKey, depth, trail) => {
    const list = childrenMap.get(parentKey) || [];
    for (const r of list) {
      const id = Number(r.id);
      if (visited.has(id)) continue;
      visited.add(id);
      const scanPaths = parseScanPaths(r.scan_paths_json);
      const nameStr = String(r.name || '').trim();
      const nextTrail = [...trail, nameStr];
      const hierarchyPath = nextTrail.join(' / ');
      ordered.push({
        id,
        parentId: r.parent_id ? Number(r.parent_id) : null,
        title: nameStr,
        name: nameStr,
        slug: makeSlug(r),
        path: scanPaths[0] || hierarchyPath,
        hierarchyPath,
        scanPaths,
        sectionType: r.section_type || 'main',
        sectionTypeLabel: getSectionTypeLabel(r.section_type),
        depth,
        isHidden: Boolean(r.is_hidden),
        sortOrder: Number(r.sort_order || 0)
      });
      walk(id, depth + 1, nextTrail);
    }
  };
  walk(0, 0, []);
  for (const r of rows) {
    const id = Number(r.id);
    if (visited.has(id)) continue;
    const scanPaths = parseScanPaths(r.scan_paths_json);
    const nameStr = String(r.name || '').trim();
    ordered.push({
      id,
      parentId: r.parent_id ? Number(r.parent_id) : null,
      title: nameStr,
      name: nameStr,
      slug: makeSlug(r),
      path: scanPaths[0] || nameStr,
      hierarchyPath: nameStr,
      scanPaths,
      sectionType: r.section_type || 'main',
      sectionTypeLabel: getSectionTypeLabel(r.section_type),
      depth: r.parent_id ? 1 : 0,
      isHidden: Boolean(r.is_hidden),
      sortOrder: Number(r.sort_order || 0)
    });
  }
  return ordered;
}

const DEFAULT_POSTER_SCOPE_MAX_DEPTH = 5;
const MAX_POSTER_SCOPE_DEPTH_CAP = 6;
const DEFAULT_POSTER_SCOPE_MAX_NODES = 650;

function normalizeScopeSegmentForMatch(raw = '') {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/[@#$%^&*!~`+=|\\:;"'<>?,._()\[\]{}\-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function buildPosterScopeTree({
  maxDepth = DEFAULT_POSTER_SCOPE_MAX_DEPTH,
  maxNodes = DEFAULT_POSTER_SCOPE_MAX_NODES,
  sectionId = null,
  parentFolderId = null,
  includeLeafFolders = false
} = {}) {
  const safeMaxDepth = Math.max(2, Math.min(MAX_POSTER_SCOPE_DEPTH_CAP, Number.parseInt(String(maxDepth || DEFAULT_POSTER_SCOPE_MAX_DEPTH), 10) || DEFAULT_POSTER_SCOPE_MAX_DEPTH));
  const safeMaxNodes = Math.max(50, Math.min(1500, Number.parseInt(String(maxNodes || DEFAULT_POSTER_SCOPE_MAX_NODES), 10) || DEFAULT_POSTER_SCOPE_MAX_NODES));
  const filterSecId = sectionId !== null && sectionId !== undefined && String(sectionId).trim() !== ''
    ? Number.parseInt(String(sectionId), 10)
    : null;
  const filterParentFolderId = parentFolderId !== null && parentFolderId !== undefined && String(parentFolderId).trim() !== ''
    ? Number.parseInt(String(parentFolderId), 10)
    : null;
  const wantLeaf = Boolean(includeLeafFolders);
  const cacheKey = `poster_scope_tree:d${safeMaxDepth}:n${safeMaxNodes}:s${filterSecId || 0}:f${filterParentFolderId || 0}:l${wantLeaf ? 1 : 0}`;

  return getCachedQuery(cacheKey, () => {
    const startedMs = Date.now();
    const sectionsOrdered = buildLightweightSectionOptions();
    const sectionById = new Map(sectionsOrdered.map((s) => [Number(s.id), s]));
    const secChildrenMap = new Map();
    for (const s of sectionsOrdered) {
      const pKey = s.parentId && sectionById.has(Number(s.parentId)) ? Number(s.parentId) : 0;
      if (!secChildrenMap.has(pKey)) secChildrenMap.set(pKey, []);
      secChildrenMap.get(pKey).push(s);
    }

    const nonVisualTypes = new Set(['apps', 'downloads', 'articles', 'audio', 'gallery']);

    // Pure SQLite queries ONLY — zero filesystem I/O!
    let folderRows = [];
    let childCountRows = [];
    if (filterParentFolderId && Number.isInteger(filterParentFolderId) && filterParentFolderId > 0) {
      const anchor = db.prepare(`
        SELECT id, section_id, parent_item_id, title, custom_title, raw_name, full_path, path_norm
        FROM library_items
        WHERE id = ? AND is_hidden = 0 AND item_type = 'folder'
      `).get(filterParentFolderId);
      if (!anchor) {
        return {
          ok: true,
          maxDepth: safeMaxDepth,
          totalNodes: 0,
          hasLazyBranches: false,
          nodes: [],
          elapsedMs: Date.now() - startedMs,
          fromCache: true
        };
      }
      folderRows = db.prepare(`
        SELECT id, section_id, parent_item_id, title, custom_title, raw_name, full_path, path_norm
        FROM library_items
        WHERE is_hidden = 0 AND item_type = 'folder' AND section_id = ?
        ORDER BY COALESCE(custom_title, title, raw_name) COLLATE NOCASE ASC, id ASC
      `).all(Number(anchor.section_id));
      childCountRows = db.prepare(`
        SELECT parent_item_id AS pid,
               COUNT(*) AS total_children,
               SUM(CASE WHEN item_type = 'folder' THEN 1 ELSE 0 END) AS folder_children
        FROM library_items
        WHERE is_hidden = 0 AND section_id = ? AND parent_item_id IS NOT NULL
        GROUP BY parent_item_id
      `).all(Number(anchor.section_id));
    } else if (filterSecId && Number.isInteger(filterSecId) && filterSecId > 0) {
      const secIds = getDescendantSectionIds(filterSecId);
      if (secIds.length > 0) {
        const ph = secIds.map(() => '?').join(', ');
        folderRows = db.prepare(`
          SELECT id, section_id, parent_item_id, title, custom_title, raw_name, full_path, path_norm
          FROM library_items
          WHERE is_hidden = 0 AND item_type = 'folder' AND section_id IN (${ph})
          ORDER BY COALESCE(custom_title, title, raw_name) COLLATE NOCASE ASC, id ASC
        `).all(...secIds);
        childCountRows = db.prepare(`
          SELECT parent_item_id AS pid,
                 COUNT(*) AS total_children,
                 SUM(CASE WHEN item_type = 'folder' THEN 1 ELSE 0 END) AS folder_children
          FROM library_items
          WHERE is_hidden = 0 AND section_id IN (${ph}) AND parent_item_id IS NOT NULL
          GROUP BY parent_item_id
        `).all(...secIds);
      }
    } else {
      folderRows = db.prepare(`
        SELECT id, section_id, parent_item_id, title, custom_title, raw_name, full_path, path_norm
        FROM library_items
        WHERE is_hidden = 0 AND item_type = 'folder'
        ORDER BY section_id ASC, COALESCE(custom_title, title, raw_name) COLLATE NOCASE ASC, id ASC
      `).all();
      childCountRows = db.prepare(`
        SELECT parent_item_id AS pid,
               COUNT(*) AS total_children,
               SUM(CASE WHEN item_type = 'folder' THEN 1 ELSE 0 END) AS folder_children
        FROM library_items
        WHERE is_hidden = 0 AND parent_item_id IS NOT NULL
        GROUP BY parent_item_id
      `).all();
    }

    const folderById = new Map();
    const rootFoldersBySection = new Map();
    const subFoldersByParent = new Map();
    for (const f of folderRows) {
      const fid = Number(f.id);
      const sid = Number(f.section_id);
      const pid = f.parent_item_id ? Number(f.parent_item_id) : null;
      folderById.set(fid, f);
      if (pid) {
        if (!subFoldersByParent.has(pid)) subFoldersByParent.set(pid, []);
        subFoldersByParent.get(pid).push(f);
      } else {
        if (!rootFoldersBySection.has(sid)) rootFoldersBySection.set(sid, []);
        rootFoldersBySection.get(sid).push(f);
      }
    }

    const childStatsByFolder = new Map();
    for (const c of childCountRows) {
      childStatsByFolder.set(Number(c.pid), {
        totalChildren: Number(c.total_children || 0),
        folderChildren: Number(c.folder_children || 0)
      });
    }

    const nodes = [];
    let hasLazyBranches = false;
    let truncated = false;
    const visitedSections = new Set();
    const visitedFolders = new Set();

    const shouldIncludeFolderNode = (folderRow, secObj, siblingsCount, level) => {
      if (wantLeaf) return true;
      const fid = Number(folderRow.id);
      const stats = childStatsByFolder.get(fid) || { totalChildren: 0, folderChildren: 0 };
      const displayTitle = String(folderRow.custom_title || folderRow.title || folderRow.raw_name || '').trim();
      if (!displayTitle) return false;
      // Always include branch/container folders that hold child folders (e.g. "2026 هندي@", series shows with seasons)
      if (stats.folderChildren > 0) return true;
      // Include generic category/year folders (e.g. "2026 هندي@", "2025 عربي") and Season folders ("الموسم 1")
      if (SEASON_SUBFOLDER_RE.test(displayTitle)) return true;
      if (isGenericCategoryFolderTitle(displayTitle, { sectionName: secObj?.title || '', itemType: 'folder' }).isGeneric) {
        return true;
      }
      // Include series/anime work folders that hold episodes when sibling count is manageable
      const secType = String(secObj?.sectionType || '').toLowerCase();
      if ((secType === 'series' || ANIME_SECTION_OR_TITLE_RE.test(`${secObj?.hierarchyPath || ''} ${displayTitle}`)) && stats.totalChildren > 0 && siblingsCount <= 60) {
        return true;
      }
      // For small folders/libraries (<= 25 direct siblings), show all folders that have items inside so users can target them immediately
      if (siblingsCount <= 25 && stats.totalChildren > 0 && level <= safeMaxDepth) {
        return true;
      }
      return false;
    };

    const walkFolderChildren = (list, secObj, parentValue, parentTrail, currentDepth) => {
      if (!Array.isArray(list) || !list.length) return { includedCount: 0, omittedCount: 0 };
      const level = currentDepth + 1;
      if (level > safeMaxDepth) {
        hasLazyBranches = true;
        return { includedCount: 0, omittedCount: list.length };
      }
      let includedCount = 0;
      let omittedCount = 0;
      for (const f of list) {
        const fid = Number(f.id);
        if (visitedFolders.has(fid)) continue;
        if (nodes.length >= safeMaxNodes) {
          truncated = true;
          hasLazyBranches = true;
          omittedCount += 1;
          continue;
        }
        if (!shouldIncludeFolderNode(f, secObj, list.length, level)) {
          omittedCount += 1;
          continue;
        }
        visitedFolders.add(fid);
        const title = String(f.custom_title || f.title || f.raw_name || '').trim() || `مجلد #${fid}`;
        const nextTrail = [...parentTrail, title];
        const hierarchyPath = nextTrail.join(' / ');
        const stats = childStatsByFolder.get(fid) || { totalChildren: 0, folderChildren: 0 };
        const childFolders = subFoldersByParent.get(fid) || [];
        const nodeObj = {
          value: `folder:${fid}`,
          nodeType: 'folder',
          id: fid,
          sectionId: Number(f.section_id),
          folderItemId: fid,
          parentValue,
          title,
          name: title,
          slug: `folder-${fid}`,
          path: String(f.full_path || hierarchyPath),
          pathNorm: String(f.path_norm || normalizePathNorm(f.full_path || '')),
          hierarchyPath,
          sectionType: secObj ? secObj.sectionType : 'main',
          depth: currentDepth,
          level,
          isHidden: false,
          childFolderCount: stats.folderChildren,
          directChildCount: stats.totalChildren,
          hasDeeperChildren: false
        };
        nodes.push(nodeObj);
        includedCount += 1;
        if (childFolders.length > 0) {
          const subRes = walkFolderChildren(childFolders, secObj, nodeObj.value, nextTrail, currentDepth + 1);
          if (subRes.omittedCount > 0) {
            nodeObj.hasDeeperChildren = true;
            nodeObj.omittedChildFolderCount = subRes.omittedCount;
            hasLazyBranches = true;
          }
        }
      }
      return { includedCount, omittedCount };
    };

    const walkSections = (parentKey, depth, trail) => {
      const list = secChildrenMap.get(parentKey) || [];
      for (const s of list) {
        const sid = Number(s.id);
        if (visitedSections.has(sid)) continue;
        if (depth + 1 > safeMaxDepth) {
          hasLazyBranches = true;
          continue;
        }
        if (nodes.length >= safeMaxNodes) {
          truncated = true;
          hasLazyBranches = true;
          continue;
        }
        visitedSections.add(sid);
        const nextTrail = [...trail, s.title];
        const hierarchyPath = nextTrail.join(' / ');
        const directFolders = rootFoldersBySection.get(sid) || [];
        const childSections = secChildrenMap.get(sid) || [];
        const nodeObj = {
          value: String(sid),
          nodeType: 'section',
          id: sid,
          sectionId: sid,
          folderItemId: null,
          parentValue: parentKey ? String(parentKey) : 'all',
          title: s.title,
          name: s.name,
          slug: s.slug,
          path: s.path,
          pathNorm: normalizePathNorm(s.path || ''),
          hierarchyPath,
          scanPaths: s.scanPaths || [],
          sectionType: s.sectionType || 'main',
          sectionTypeLabel: s.sectionTypeLabel || '',
          depth,
          level: depth + 1,
          isHidden: Boolean(s.isHidden),
          childFolderCount: directFolders.length + childSections.length,
          directChildCount: directFolders.length + childSections.length,
          hasDeeperChildren: false
        };
        nodes.push(nodeObj);

        // Recurse into sub-sections first
        if (childSections.length > 0) {
          walkSections(sid, depth + 1, nextTrail);
        }

        // Then recurse into indexed library_items folders under this section (skip non-visual sections)
        if (directFolders.length > 0 && !nonVisualTypes.has(String(s.sectionType || '').toLowerCase())) {
          const folderRes = walkFolderChildren(directFolders, s, nodeObj.value, nextTrail, depth + 1);
          if (folderRes.omittedCount > 0) {
            nodeObj.hasDeeperChildren = true;
            nodeObj.omittedChildFolderCount = folderRes.omittedCount;
            hasLazyBranches = true;
          }
        }
      }
    };

    if (filterParentFolderId && folderById.has(filterParentFolderId)) {
      // Lazy branch load for a specific parent folder
      const anchor = folderById.get(filterParentFolderId);
      const secObj = sectionById.get(Number(anchor.section_id)) || null;
      const trail = secObj ? secObj.hierarchyPath.split(' / ').filter(Boolean) : [];
      const chain = [];
      let cur = anchor;
      const guard = new Set();
      while (cur && !guard.has(Number(cur.id))) {
        guard.add(Number(cur.id));
        chain.unshift(String(cur.custom_title || cur.title || cur.raw_name || '').trim());
        cur = cur.parent_item_id ? folderById.get(Number(cur.parent_item_id)) : null;
      }
      const fullTrail = [...trail, ...chain];
      const anchorDepth = Math.max(1, fullTrail.length - 1);
      const directSubFolders = subFoldersByParent.get(filterParentFolderId) || [];
      walkFolderChildren(directSubFolders, secObj, `folder:${filterParentFolderId}`, fullTrail, anchorDepth + 1);
    } else if (filterSecId && sectionById.has(filterSecId)) {
      const targetSec = sectionById.get(filterSecId);
      const baseTrail = targetSec.hierarchyPath.split(' / ').filter(Boolean);
      const directFolders = rootFoldersBySection.get(filterSecId) || [];
      const childSections = secChildrenMap.get(filterSecId) || [];
      if (childSections.length > 0) {
        walkSections(filterSecId, targetSec.depth + 1, baseTrail);
      }
      if (directFolders.length > 0) {
        walkFolderChildren(directFolders, targetSec, String(filterSecId), baseTrail, targetSec.depth + 1);
      }
    } else {
      walkSections(0, 0, []);
    }

    return {
      ok: true,
      maxDepth: safeMaxDepth,
      totalNodes: nodes.length,
      hasLazyBranches,
      truncated,
      nodes,
      elapsedMs: Date.now() - startedMs,
      fromCache: true
    };
  }, 30000);
}

app.get('/api/admin/sections/options', requireAdminAuth, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const sections = buildLightweightSectionOptions();
  if (String(req.query?.includeDeepFolders || '') === '1') {
    const scopeTree = buildPosterScopeTree({
      maxDepth: req.query?.maxDepth,
      includeLeafFolders: String(req.query?.includeLeafFolders || '') === '1'
    });
    return res.json({ ok: true, sections, scopeTree: scopeTree.nodes, maxDepth: scopeTree.maxDepth, hasLazyBranches: scopeTree.hasLazyBranches });
  }
  return res.json({ ok: true, sections });
});

app.get('/api/admin/posters/scope-tree', requireAdminAuth, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (!hasPermission(req.adminUser, 'sections') && !hasPermission(req.adminUser, 'items') && !hasPermission(req.adminUser, 'edit')) {
    return res.status(403).json({ error: 'ليس لديك صلاحية استعراض نطاق جلب الصور.' });
  }
  const tree = buildPosterScopeTree({
    maxDepth: req.query?.maxDepth,
    maxNodes: req.query?.maxNodes,
    sectionId: req.query?.sectionId || null,
    parentFolderId: req.query?.parentFolderId || null,
    includeLeafFolders: String(req.query?.includeLeafFolders || '') === '1'
  });
  return res.json(tree);
});

app.get('/api/admin/sections', requireAdminAuth, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.query.all === '1') {
    if (req.query.lite === '1') {
      return res.json({ sections: buildLightweightSectionOptions() });
    }
    const allRows = db.prepare('SELECT * FROM sections ORDER BY parent_id IS NOT NULL ASC, sort_order ASC, id ASC').all();
    return res.json({
      sections: allRows.map((r) => serializeSectionCard(r, true, req.adminUser))
    });
  }

  const parentIdRaw = String(req.query.parentId || '').trim();
  const parentId = parentIdRaw ? Number.parseInt(parentIdRaw, 10) : null;

  const rows = parentId
    ? db.prepare('SELECT * FROM sections WHERE parent_id = ? ORDER BY sort_order ASC, id ASC').all(parentId)
    : db.prepare('SELECT * FROM sections WHERE parent_id IS NULL ORDER BY sort_order ASC, id ASC').all();

  const currentSection = parentId ? db.prepare('SELECT * FROM sections WHERE id = ?').get(parentId) : null;
  const breadcrumbs = buildSectionBreadcrumbs(parentId);

  const allSectionsSerialized = rows.map((r) => serializeSectionCard(r, true, req.adminUser));
  const pagedSections = applyListPagination(allSectionsSerialized, req.query, {
    pageParam: 'sectionsPage',
    limitParam: 'sectionsLimit',
    offsetParam: 'sectionsOffset'
  });

  // Also include items inside currentSection if opened (for managing manual/auto items right under the section)
  let items = [];
  if (currentSection) {
    const rawItems = db.prepare('SELECT * FROM library_items WHERE section_id = ? AND parent_item_id IS NULL ORDER BY id DESC').all(currentSection.id);
    items = sortCards(rawItems.map((it) => serializeItemCard(it, currentSection, null)), 'default');
  }
  const pagedItems = applyListPagination(items, req.query, {
    pageParam: 'itemsPage',
    limitParam: 'itemsLimit',
    offsetParam: 'itemsOffset'
  });

  res.json({
    currentSection: currentSection ? serializeSectionCard(currentSection, true, req.adminUser) : null,
    breadcrumbs,
    sections: pagedSections.items,
    sectionsPagination: pagedSections.pagination,
    items: pagedItems.items,
    itemsPagination: pagedItems.pagination
  });
});

const rawPosterUploadMiddleware = express.raw({
  type: (req) => {
    const ct = String(req.headers['content-type'] || '').toLowerCase();
    return ct.startsWith('multipart/form-data') || ct.startsWith('image/') || ct.startsWith('application/octet-stream');
  },
  limit: '8mb'
});

app.post('/api/admin/posters/upload', requireAdminAuth, rawPosterUploadMiddleware, (req, res) => {
  if (!hasPermission(req.adminUser, 'sections') && !hasPermission(req.adminUser, 'items') && !hasPermission(req.adminUser, 'publish') && !hasPermission(req.adminUser, 'edit')) {
    return res.status(403).json({ error: 'ليس لديك صلاحية رفع الصور.' });
  }
  const prefix = String(req.query?.prefix || req.headers['x-poster-prefix'] || 'sec').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 20) || 'sec';
  const ct = String(req.headers['content-type'] || '').toLowerCase();

  try {
    let fileName = '';
    if (ct.startsWith('multipart/form-data')) {
      const part = extractMultipartFile(req.body, req.headers['content-type']);
      if (!part || !part.buffer || part.buffer.length === 0) {
        return res.status(400).json({ error: 'لم يتم العثور على ملف صورة صالح داخل الطلب.' });
      }
      const extHint = part.mimeType || path.extname(part.fileName || '');
      fileName = savePosterBuffer(part.buffer, extHint, prefix);
    } else if (Buffer.isBuffer(req.body) && req.body.length > 0) {
      fileName = savePosterBuffer(req.body, ct, prefix);
    } else if (req.body && typeof req.body === 'object' && req.body.posterDataUrl) {
      fileName = saveBase64Poster(req.body.posterDataUrl, prefix);
    } else {
      return res.status(400).json({ error: 'ملف الصورة فارغ أو غير مدعوم.' });
    }
    const rev = bumpMediaAssetRevision();
    return res.status(201).json({
      ok: true,
      fileName,
      posterUrl: `/uploads/posters/${encodeURIComponent(fileName)}?v=${rev}`
    });
  } catch (err) {
    return res.status(400).json({ error: err && err.message ? err.message : 'فشل رفع الصورة.' });
  }
});

// =========================================================================
// Admin Auto-Fetch Missing Content Posters (Non-Blocking Background Jobs)
// =========================================================================
const posterFetchJobs = new Map();
let activePosterFetchJobId = '';

function prunePosterFetchJobs() {
  for (const [k, job] of posterFetchJobs.entries()) {
    if (k !== activePosterFetchJobId && job && job.done && Array.isArray(job.logs) && job.logs.length > 40) {
      job.logs = job.logs.slice(0, 40);
    }
  }
  if (posterFetchJobs.size <= 10) return;
  const keys = Array.from(posterFetchJobs.keys());
  for (const k of keys.slice(0, keys.length - 10)) {
    if (k !== activePosterFetchJobId) posterFetchJobs.delete(k);
  }
}

function getDescendantSectionIds(rootSectionId) {
  const allSecs = db.prepare('SELECT id, parent_id FROM sections').all();
  const childrenByParent = new Map();
  for (const s of allSecs) {
    const pid = s.parent_id ? Number(s.parent_id) : 0;
    if (!childrenByParent.has(pid)) childrenByParent.set(pid, []);
    childrenByParent.get(pid).push(Number(s.id));
  }
  const result = [];
  const visited = new Set();
  const queue = [Number(rootSectionId)];
  while (queue.length) {
    const cur = queue.shift();
    if (visited.has(cur)) continue;
    visited.add(cur);
    result.push(cur);
    const kids = childrenByParent.get(cur) || [];
    for (const k of kids) queue.push(k);
  }
  return result;
}

const posterFingerprintCache = new Map();

function inspectPosterFileFast(filePath) {
  if (!filePath) return { valid: false, fingerprint: '', size: 0, filePath: '' };
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size < 64 || st.size > 12 * 1024 * 1024) {
      return { valid: false, fingerprint: '', size: 0, filePath: '' };
    }
    const cacheKey = `${filePath}|${st.size}|${Math.round(st.mtimeMs || 0)}`;
    if (posterFingerprintCache.has(cacheKey)) {
      return posterFingerprintCache.get(cacheKey);
    }
    const fd = fs.openSync(filePath, 'r');
    let res;
    try {
      const sampleLen = Math.min(st.size, 8192);
      const head = Buffer.alloc(sampleLen);
      const read = fs.readSync(fd, head, 0, sampleLen, 0);
      if (read < 12) {
        res = { valid: false, fingerprint: '', size: st.size, filePath };
      } else {
        const isJpg = head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff;
        const isPng =
          head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47 &&
          head[4] === 0x0d && head[5] === 0x0a && head[6] === 0x1a && head[7] === 0x0a;
        const isWebp =
          head.slice(0, 4).toString('ascii') === 'RIFF' &&
          head.slice(8, 12).toString('ascii') === 'WEBP';
        if (!isJpg && !isPng && !isWebp) {
          res = { valid: false, fingerprint: '', size: st.size, filePath };
        } else {
          const hash = crypto.createHash('sha1').update(String(st.size)).update(':').update(head.subarray(0, read));
          if (st.size > 16384) {
            const tail = Buffer.alloc(4096);
            const tailRead = fs.readSync(fd, tail, 0, 4096, st.size - 4096);
            if (tailRead > 0) hash.update(tail.subarray(0, tailRead));
          }
          res = { valid: true, fingerprint: hash.digest('hex'), size: st.size, filePath };
        }
      }
    } finally {
      fs.closeSync(fd);
    }
    if (posterFingerprintCache.size >= 2500) {
      const oldestKey = posterFingerprintCache.keys().next().value;
      if (oldestKey !== undefined) posterFingerprintCache.delete(oldestKey);
    }
    posterFingerprintCache.set(cacheKey, res);
    return res;
  } catch (_e) {
    return { valid: false, fingerprint: '', size: 0, filePath: '' };
  }
}

const GENERIC_FOLDER_POSTER_RE = /^(?:poster|cover|folder|thumb|backdrop)\.(?:jpe?g|png|webp)$/i;
const FALLBACK_OR_ICON_POSTER_RE = /^(?:default|fallback|placeholder|no[-_]?poster|no[-_]?image|no[-_]?cover|missing|blank|empty|unknown|logo|favicon|icon|brand|section[-_]?\d*|sec[-_]?\d*|cat(?:egory)?[-_]?\d*|alkamel|straha|poster[-_]?default|thumb[-_]?default|default[-_]?poster|default[-_]?cover)(?:[-_.].*)?$/i;

function isFallbackOrIconPosterName(fileName) {
  const base = path.basename(String(fileName || '').replace(/\\/g, '/')).trim().toLowerCase();
  if (!base) return false;
  if (GENERIC_FOLDER_POSTER_RE.test(base)) return false;
  if (/^(?:auto_item_|item_)\d+/i.test(base)) return false;
  return FALLBACK_OR_ICON_POSTER_RE.test(base);
}

function normalizePosterFetchMode(rawMode) {
  const m = String(rawMode || 'missing_only').trim().toLowerCase();
  if (m === 'replace_inherited' || m === 'replace_fallback' || m === 'inherited') return 'replace_inherited';
  if (m === 'force_all' || m === 'all' || m === 'refetch_all') return 'force_all';
  return 'missing_only';
}

let cachedDefaultAssetFingerprints = null;

function getCachedDefaultAssetFingerprints() {
  if (cachedDefaultAssetFingerprints) return cachedDefaultAssetFingerprints;
  const set = new Set();
  const defaultAssetCandidates = [
    path.join(PUBLIC_DIR, 'assets', 'logo.png'),
    path.join(PUBLIC_DIR, 'assets', 'img', 'logo.png'),
    path.join(PUBLIC_DIR, 'assets', 'img', 'alkamel-logo.png'),
    path.join(PUBLIC_DIR, 'assets', 'img', 'default-poster.jpg'),
    path.join(PUBLIC_DIR, 'assets', 'img', 'default-poster.png'),
    path.join(PUBLIC_DIR, 'assets', 'img', 'default-poster.webp'),
    path.join(PUBLIC_DIR, 'favicon.png')
  ];
  for (const assetPath of defaultAssetCandidates) {
    const info = inspectPosterFileFast(assetPath);
    if (info.valid && info.fingerprint) {
      set.add(info.fingerprint);
    }
  }
  cachedDefaultAssetFingerprints = set;
  return set;
}

function listCentralPosterFilenamesSet() {
  const names = new Set();
  const dirs = [activePostersDir, POSTERS_DIR];
  for (const dir of dirs) {
    if (!dir) continue;
    try {
      const entries = fs.readdirSync(dir);
      for (const f of entries) {
        if (f) names.add(String(f).toLowerCase());
      }
    } catch (_e) {}
  }
  return names;
}

function listCentralPosterFilenamesSetCached() {
  return getCachedQuery(`central_poster_names:${activePostersDir}`, () => listCentralPosterFilenamesSet(), 20000);
}

function buildSectionAndDefaultPosterContext(secRows, { targetSectionIds = null, budget = null, skipDiskRoots = false } = {}) {
  const sectionPosterBasenames = new Set();
  const sectionPosterPaths = new Set();
  const sectionPosterFingerprints = new Set();
  const defaultAssetFingerprints = getCachedDefaultAssetFingerprints();

  const targetIdSet = Array.isArray(targetSectionIds) && targetSectionIds.length > 0
    ? new Set(targetSectionIds.map((id) => Number(id)))
    : null;

  const registerSectionFile = (filePath, { inspectDisk = true } = {}) => {
    if (!filePath) return;
    const norm = canonicalPathKey(normalizeDiskPath(filePath));
    if (norm) sectionPosterPaths.add(norm);
    if (!inspectDisk) return;
    if (budget && budget.isExceeded()) return;
    if (budget) budget.ops += 1;
    const info = inspectPosterFileFast(filePath);
    if (info.valid && info.fingerprint) {
      sectionPosterFingerprints.add(info.fingerprint);
    }
  };

  for (const sec of (secRows || [])) {
    if (sec?.poster_path) {
      const safe = path.basename(String(sec.poster_path).replace(/\\/g, '/')).trim();
      if (safe) {
        sectionPosterBasenames.add(safe.toLowerCase());
        registerSectionFile(path.join(activePostersDir, safe), { inspectDisk: true });
        if (POSTERS_DIR !== activePostersDir) {
          registerSectionFile(path.join(POSTERS_DIR, safe), { inspectDisk: true });
        }
      }
    }
    // Only scan disk roots for targeted sections (never all unrelated sections on slow H:\ drives!)
    if (skipDiskRoots) continue;
    if (targetIdSet && !targetIdSet.has(Number(sec?.id))) continue;
    if (budget && budget.isExceeded()) continue;
    for (const scanRoot of parseScanPaths(sec?.scan_paths_json)) {
      if (budget && budget.isExceeded()) break;
      const normRoot = normalizeDiskPath(scanRoot);
      if (!normRoot || isBlockedSystemPath(normRoot)) continue;
      for (const base of ['poster', 'cover', 'folder', 'thumb', 'backdrop']) {
        for (const ext of ['.jpg', '.jpeg', '.png', '.webp']) {
          if (budget && budget.isExceeded()) break;
          const cand = path.join(normRoot, `${base}${ext}`);
          if (cachedFileExists(cand)) {
            registerSectionFile(cand, { inspectDisk: true });
          }
        }
      }
    }
  }

  return {
    sectionPosterBasenames,
    sectionPosterPaths,
    sectionPosterFingerprints,
    defaultAssetFingerprints
  };
}

function resolveItemActivePosterFile(item, { fast = false, dbOnly = false, centralFileSet = null, budget = null } = {}) {
  if (!item) return { valid: false, sourceType: '', filePath: '', fingerprint: '', relinkedPath: '' };
  const skipDisk = Boolean(dbOnly || (budget && budget.isExceeded()));

  if (item.custom_poster_path) {
    const safe = path.basename(String(item.custom_poster_path).replace(/\\/g, '/')).trim();
    if (safe) {
      const safeLow = safe.toLowerCase();
      if (centralFileSet && !centralFileSet.has(safeLow)) {
        // Fast O(1) miss: central poster file does not exist on disk
      } else if (skipDisk) {
        return {
          valid: true,
          sourceType: 'custom',
          filePath: path.join(activePostersDir, safe),
          fingerprint: '',
          relinkedPath: ''
        };
      } else {
        if (budget) budget.ops += 1;
        const p1 = path.join(activePostersDir, safe);
        const info1 = inspectPosterFileFast(p1);
        if (info1.valid) {
          return { valid: true, sourceType: 'custom', filePath: p1, fingerprint: info1.fingerprint, relinkedPath: '' };
        }
        const p2 = path.join(POSTERS_DIR, safe);
        if (p2 !== p1) {
          const info2 = inspectPosterFileFast(p2);
          if (info2.valid) {
            return { valid: true, sourceType: 'custom', filePath: p2, fingerprint: info2.fingerprint, relinkedPath: '' };
          }
        }
      }
    }
  }

  const selectedCand = String(item.selected_poster_path || '').trim();
  if (selectedCand) {
    if (skipDisk) {
      return { valid: true, sourceType: 'selected', filePath: selectedCand, fingerprint: '', relinkedPath: '' };
    }
    if (budget) budget.ops += 1;
    const infoSel = inspectPosterFileFast(selectedCand);
    if (infoSel.valid) {
      return { valid: true, sourceType: 'selected', filePath: selectedCand, fingerprint: infoSel.fingerprint, relinkedPath: '' };
    }
  }

  const diskCand = String(item.disk_poster_path || '').trim();
  if (diskCand && diskCand !== selectedCand) {
    if (skipDisk) {
      return { valid: true, sourceType: 'disk', filePath: diskCand, fingerprint: '', relinkedPath: '' };
    }
    if (budget) budget.ops += 1;
    const infoDisk = inspectPosterFileFast(diskCand);
    if (infoDisk.valid) {
      return { valid: true, sourceType: 'disk', filePath: diskCand, fingerprint: infoDisk.fingerprint, relinkedPath: '' };
    }
  }

  if (!fast && !skipDisk) {
    const localFound = findLocalDiskPosterNearItem(item);
    if (localFound) {
      const infoLoc = inspectPosterFileFast(localFound);
      if (infoLoc.valid) {
        return { valid: true, sourceType: 'local', filePath: localFound, fingerprint: infoLoc.fingerprint, relinkedPath: localFound };
      }
    }
  }

  return { valid: false, sourceType: '', filePath: '', fingerprint: '', relinkedPath: '' };
}

function classifyItemPosterStatus(item, _sectionRow, ctx, { fast = false, dbOnly = false, centralFileSet = null, budget = null, preResolvedActive = null, duplicatePaths = null, duplicateFingerprints = null } = {}) {
  const active = preResolvedActive || resolveItemActivePosterFile(item, { fast, dbOnly, centralFileSet, budget });
  if (!active.valid) {
    return {
      status: 'missing',
      reason: 'no_valid_image',
      resolvedPath: '',
      fingerprint: '',
      relinkedPath: '',
      sourceType: ''
    };
  }

  const normKey = canonicalPathKey(normalizeDiskPath(active.filePath));
  const baseName = path.basename(String(active.filePath || '').replace(/\\/g, '/')).trim().toLowerCase();
  const customBase = item.custom_poster_path
    ? path.basename(String(item.custom_poster_path).replace(/\\/g, '/')).trim().toLowerCase()
    : '';

  // 1) Matches any section poster (same filename, same disk path, or identical image bytes)
  if (ctx) {
    if (customBase && ctx.sectionPosterBasenames.has(customBase)) {
      return { status: 'inherited_or_fallback', reason: 'matches_section_poster', resolvedPath: active.filePath, fingerprint: active.fingerprint, relinkedPath: active.relinkedPath, sourceType: active.sourceType };
    }
    if (normKey && ctx.sectionPosterPaths.has(normKey)) {
      return { status: 'inherited_or_fallback', reason: 'matches_section_poster_path', resolvedPath: active.filePath, fingerprint: active.fingerprint, relinkedPath: active.relinkedPath, sourceType: active.sourceType };
    }
    if (active.fingerprint && ctx.sectionPosterFingerprints.has(active.fingerprint)) {
      return { status: 'inherited_or_fallback', reason: 'matches_section_poster_content', resolvedPath: active.filePath, fingerprint: active.fingerprint, relinkedPath: active.relinkedPath, sourceType: active.sourceType };
    }
    if (active.fingerprint && ctx.defaultAssetFingerprints.has(active.fingerprint)) {
      return { status: 'inherited_or_fallback', reason: 'matches_default_asset', resolvedPath: active.filePath, fingerprint: active.fingerprint, relinkedPath: active.relinkedPath, sourceType: active.sourceType };
    }
  }

  // 2) Filename indicates a default/fallback/icon/section placeholder image
  if (isFallbackOrIconPosterName(baseName) || (customBase && isFallbackOrIconPosterName(customBase))) {
    return { status: 'inherited_or_fallback', reason: 'default_or_icon_filename', resolvedPath: active.filePath, fingerprint: active.fingerprint, relinkedPath: active.relinkedPath, sourceType: active.sourceType };
  }

  // 3) Disk poster inherited from a parent/section directory instead of item's own folder/sidecar
  if (active.sourceType === 'selected' || active.sourceType === 'disk') {
    const itemFull = normalizeDiskPath(item.full_path || '');
    const posterNorm = normalizeDiskPath(active.filePath);
    if (itemFull && posterNorm) {
      if (item.item_type === 'folder' || item.item_type === 'movie') {
        if (!isPathInsideRoot(posterNorm, itemFull)) {
          return { status: 'inherited_or_fallback', reason: 'inherited_parent_poster', resolvedPath: active.filePath, fingerprint: active.fingerprint, relinkedPath: active.relinkedPath, sourceType: active.sourceType };
        }
      } else if (item.item_type === 'video') {
        if (GENERIC_FOLDER_POSTER_RE.test(baseName)) {
          return { status: 'inherited_or_fallback', reason: 'inherited_folder_poster', resolvedPath: active.filePath, fingerprint: active.fingerprint, relinkedPath: active.relinkedPath, sourceType: active.sourceType };
        }
      }
    }
  }

  // 4) Exact same poster path or image bytes duplicated across multiple distinct titles (bulk fallback copy)
  if (duplicatePaths && normKey && duplicatePaths.has(normKey)) {
    return { status: 'inherited_or_fallback', reason: 'duplicate_shared_poster', resolvedPath: active.filePath, fingerprint: active.fingerprint, relinkedPath: active.relinkedPath, sourceType: active.sourceType };
  }
  if (duplicateFingerprints && active.fingerprint && duplicateFingerprints.has(active.fingerprint)) {
    return { status: 'inherited_or_fallback', reason: 'duplicate_shared_poster_content', resolvedPath: active.filePath, fingerprint: active.fingerprint, relinkedPath: active.relinkedPath, sourceType: active.sourceType };
  }

  return {
    status: 'valid_own',
    reason: 'unique_valid_poster',
    resolvedPath: active.filePath,
    fingerprint: active.fingerprint,
    relinkedPath: active.relinkedPath,
    sourceType: active.sourceType
  };
}

function itemHasValidPosterNow(item, { fast = false, sectionRow = null, posterCtx = null, replaceInherited = false, duplicatePaths = null, duplicateFingerprints = null } = {}) {
  const cls = classifyItemPosterStatus(item, sectionRow, posterCtx, { fast, duplicatePaths, duplicateFingerprints });
  const hasPoster = replaceInherited ? cls.status === 'valid_own' : cls.status !== 'missing';
  return {
    hasPoster,
    status: cls.status,
    reason: cls.reason,
    resolvedPath: cls.resolvedPath,
    fingerprint: cls.fingerprint,
    relinkedPath: cls.relinkedPath
  };
}

const EPISODE_TITLE_RE = /(?:^|[\s._\-\(\[])(?:الحلقة|حلقة|ح\s*\d{1,3}|ep\.?\s*\d{1,3}|episode\s*\d{1,3}|s\d{1,2}\s*e\d{1,3}|e\d{1,3})(?=$|[\s._\-\)\]])|^\d{1,3}$/i;
const SERIES_PARENT_RE = /مسلسل|موسم|الموسم|انمي|أنمي|رمضان|season|series|anime/i;
const SEASON_SUBFOLDER_RE = /^(?:(?:الموسم|موسم|الجزء|جزء)\s*\d+|season\s*\d+|s\d{1,2}|cd\s*\d+|disc\s*\d+|extras?|samples?)$/i;

function isSkippedEpisodeOrSeasonItem(row, sec, rowById) {
  if (!row || !row.parent_item_id) return false;
  if (row.item_type === 'movie') return false;
  const secType = String(sec?.section_type || '').toLowerCase();
  const titleStr = String(row.custom_title || row.title || row.raw_name || '').trim();
  const parentRow = rowById.get(Number(row.parent_item_id)) || null;
  const parentTitle = String(parentRow?.custom_title || parentRow?.title || parentRow?.raw_name || '').trim();

  if (row.item_type === 'video') {
    // Skip episodes inside series sections, episode-numbered files, or videos inside a series/season folder
    if (secType === 'series') return true;
    if (EPISODE_TITLE_RE.test(titleStr)) return true;
    if (parentTitle && SERIES_PARENT_RE.test(parentTitle)) return true;
    // Allow standalone movie video files inside category/year subfolders (e.g. افلام اجنبي/2026/Agent Shaan Elite Pursuit (2026).mp4)
    return false;
  }

  if (row.item_type === 'folder') {
    // Skip pure Season / CD / Extras sub-folders; allow nested movie/series folders inside year/category folders
    if (SEASON_SUBFOLDER_RE.test(titleStr)) return true;
    if (secType === 'series' && parentTitle && SERIES_PARENT_RE.test(parentTitle)) return true;
    return false;
  }

  return true;
}

function buildFolderHierarchyInfo(folderRow) {
  if (!folderRow) return { hierarchyPath: '', level: 1 };
  const opts = buildLightweightSectionOptions();
  const secObj = opts.find((s) => Number(s.id) === Number(folderRow.section_id)) || null;
  const secTrail = secObj ? secObj.hierarchyPath.split(' / ').filter(Boolean) : [];
  const folderChain = [];
  let cur = folderRow;
  const guard = new Set();
  const getByIdStmt = db.prepare('SELECT id, section_id, parent_item_id, title, custom_title, raw_name FROM library_items WHERE id = ?');
  while (cur && !guard.has(Number(cur.id))) {
    guard.add(Number(cur.id));
    const nm = String(cur.custom_title || cur.title || cur.raw_name || '').trim();
    if (nm) folderChain.unshift(nm);
    if (!cur.parent_item_id) break;
    cur = getByIdStmt.get(Number(cur.parent_item_id));
  }
  const fullTrail = [...secTrail, ...folderChain];
  return {
    hierarchyPath: fullTrail.join(' / '),
    level: Math.max(1, fullTrail.length)
  };
}

function resolvePosterTargetSection({ sectionId, folderItemId, sectionSlug, sectionPath, folderPath, scope } = {}) {
  const scopeNorm = String(scope || '').trim().toLowerCase();
  const rawId = sectionId !== undefined && sectionId !== null ? String(sectionId).trim() : '';
  const rawFolderId = folderItemId !== undefined && folderItemId !== null ? String(folderItemId).trim() : '';
  const rawSlug = sectionSlug !== undefined && sectionSlug !== null ? String(sectionSlug).trim() : '';
  const rawPath = String(folderPath || sectionPath || '').trim();

  // Extract explicit folder ID from either folderItemId, "folder:<id>" in sectionId, or "folder-<id>" in slug
  let explicitFolderId = null;
  if (rawFolderId) {
    const parsedF = Number.parseInt(rawFolderId.replace(/^folder:/i, ''), 10);
    if (Number.isInteger(parsedF) && parsedF > 0) explicitFolderId = parsedF;
  } else if (/^folder:\d+$/i.test(rawId)) {
    explicitFolderId = Number.parseInt(rawId.slice(7), 10);
  } else if (scopeNorm === 'folder' && /^\d+$/.test(rawId)) {
    explicitFolderId = Number.parseInt(rawId, 10);
  } else if (/^folder-\d+$/i.test(rawSlug)) {
    explicitFolderId = Number.parseInt(rawSlug.slice(7), 10);
  }

  if (!explicitFolderId && (scopeNorm === 'all' || rawId.toLowerCase() === 'all' || (!rawId && !rawSlug && !rawPath))) {
    return { isAll: true, isFolder: false, scope: 'all', sectionId: null, folderItemId: null, sectionName: 'جميع الأقسام', hierarchyPath: 'جميع الأقسام', level: 0 };
  }

  if (explicitFolderId) {
    const folderRow = db.prepare(`
      SELECT id, section_id, parent_item_id, item_type, title, custom_title, raw_name, full_path, path_norm
      FROM library_items
      WHERE id = ? AND item_type = 'folder'
    `).get(explicitFolderId);
    if (!folderRow) {
      return { error: 'المجلد الفرعي المحدد غير موجود في الفهرس.' };
    }
    const { hierarchyPath, level } = buildFolderHierarchyInfo(folderRow);
    const folderTitle = String(folderRow.custom_title || folderRow.title || folderRow.raw_name || '').trim();
    return {
      isAll: false,
      isFolder: true,
      scope: 'folder',
      sectionId: Number(folderRow.section_id),
      folderItemId: Number(folderRow.id),
      folderTitle,
      folderPath: String(folderRow.full_path || ''),
      folderPathNorm: String(folderRow.path_norm || normalizePathNorm(folderRow.full_path || '')),
      sectionName: hierarchyPath || folderTitle,
      hierarchyPath: hierarchyPath || folderTitle,
      level
    };
  }

  const opts = buildLightweightSectionOptions();
  if (rawId && !/^folder:/i.test(rawId)) {
    const parsedId = Number.parseInt(rawId, 10);
    if (Number.isInteger(parsedId) && parsedId > 0) {
      const byOpt = opts.find((s) => Number(s.id) === parsedId);
      if (byOpt) {
        return {
          isAll: false,
          isFolder: false,
          scope: 'section',
          sectionId: Number(byOpt.id),
          folderItemId: null,
          sectionName: byOpt.hierarchyPath || byOpt.name,
          hierarchyPath: byOpt.hierarchyPath || byOpt.name,
          level: Number(byOpt.depth || 0) + 1
        };
      }
      const sec = db.prepare('SELECT id, name FROM sections WHERE id = ?').get(parsedId);
      if (sec) {
        return { isAll: false, isFolder: false, scope: 'section', sectionId: Number(sec.id), folderItemId: null, sectionName: sec.name, hierarchyPath: sec.name, level: 1 };
      }
      return { error: 'القسم المحدد غير موجود.' };
    }
  }

  if (rawSlug) {
    const slugLow = rawSlug.toLowerCase();
    const bySlug = opts.find((s) => s.slug.toLowerCase() === slugLow);
    if (bySlug) {
      return { isAll: false, isFolder: false, scope: 'section', sectionId: Number(bySlug.id), folderItemId: null, sectionName: bySlug.hierarchyPath || bySlug.name, hierarchyPath: bySlug.hierarchyPath || bySlug.name, level: Number(bySlug.depth || 0) + 1 };
    }
    const idTail = rawSlug.match(/-(\d+)$/);
    if (idTail) {
      const byTail = opts.find((s) => Number(s.id) === Number(idTail[1]));
      if (byTail) {
        return { isAll: false, isFolder: false, scope: 'section', sectionId: Number(byTail.id), folderItemId: null, sectionName: byTail.hierarchyPath || byTail.name, hierarchyPath: byTail.hierarchyPath || byTail.name, level: Number(byTail.depth || 0) + 1 };
      }
    }
  }

  if (rawPath) {
    const normDiskPath = normalizeDiskPath(rawPath).toLowerCase();
    const normPathKey = normalizePathNorm(rawPath);
    const canonKey = canonicalPathKey(rawPath);
    const normSeg = normalizeScopeSegmentForMatch(rawPath);
    const byPath = opts.find((s) =>
      s.hierarchyPath === rawPath ||
      s.path === rawPath ||
      normalizeScopeSegmentForMatch(s.hierarchyPath) === normSeg ||
      (normDiskPath && s.scanPaths.some((p) => normalizeDiskPath(p).toLowerCase() === normDiskPath || canonicalPathKey(p) === canonKey))
    );
    if (byPath) {
      return { isAll: false, isFolder: false, scope: 'section', sectionId: Number(byPath.id), folderItemId: null, sectionName: byPath.hierarchyPath || byPath.name, hierarchyPath: byPath.hierarchyPath || byPath.name, level: Number(byPath.depth || 0) + 1 };
    }

    // Also match deep indexed folder rows by exact path, normalized path, hierarchy trail, or special-symbol-normalized title (e.g. "2026 هندي@" vs "2026 هندي")
    const candidateFolders = db.prepare(`
      SELECT id, section_id, parent_item_id, item_type, title, custom_title, raw_name, full_path, path_norm
      FROM library_items
      WHERE is_hidden = 0 AND item_type = 'folder'
    `).all();
    const rawParts = rawPath.split('/').map((p) => normalizeScopeSegmentForMatch(p)).filter(Boolean);
    const rawTailNorm = rawParts.length ? rawParts[rawParts.length - 1] : normSeg;

    let matchedFolder = candidateFolders.find((f) => {
      const fNorm = String(f.path_norm || normalizePathNorm(f.full_path || ''));
      const fCanon = canonicalPathKey(f.full_path || '');
      return (normPathKey && fNorm === normPathKey) || (canonKey && fCanon === canonKey) || (normDiskPath && normalizeDiskPath(f.full_path || '').toLowerCase() === normDiskPath);
    });
    if (!matchedFolder && rawSegOrPathMatches(rawPath)) {
      matchedFolder = candidateFolders.find((f) => {
        const fTitle = String(f.custom_title || f.title || f.raw_name || '').trim();
        const fTitleNorm = normalizeScopeSegmentForMatch(fTitle);
        if (!fTitleNorm || fTitleNorm !== rawTailNorm) return false;
        if (rawParts.length <= 1) return true;
        const info = buildFolderHierarchyInfo(f);
        const hParts = info.hierarchyPath.split('/').map((p) => normalizeScopeSegmentForMatch(p)).filter(Boolean);
        return hParts.length >= rawParts.length && rawParts.every((rp, idx) => hParts[hParts.length - rawParts.length + idx] === rp);
      });
    }
    if (matchedFolder) {
      const { hierarchyPath, level } = buildFolderHierarchyInfo(matchedFolder);
      const folderTitle = String(matchedFolder.custom_title || matchedFolder.title || matchedFolder.raw_name || '').trim();
      return {
        isAll: false,
        isFolder: true,
        scope: 'folder',
        sectionId: Number(matchedFolder.section_id),
        folderItemId: Number(matchedFolder.id),
        folderTitle,
        folderPath: String(matchedFolder.full_path || ''),
        folderPathNorm: String(matchedFolder.path_norm || normalizePathNorm(matchedFolder.full_path || '')),
        sectionName: hierarchyPath || folderTitle,
        hierarchyPath: hierarchyPath || folderTitle,
        level
      };
    }
  }

  return { error: 'القسم المحدد غير موجود.' };
}

function rawSegOrPathMatches(rawPath) {
  return Boolean(String(rawPath || '').trim().length > 0);
}

/**
 * Restricts SQLite library_items rows strictly to a selected deep folder branch
 * (walking parent_item_id descendants + normalized path prefix matching to support symbols like "@").
 */
function filterRowsToDeepFolderBranch(rows, { folderItemId = null, folderPath = '', folderPathNorm = '' } = {}) {
  const targetFolderId = folderItemId ? Number(folderItemId) : null;
  if (!targetFolderId && !folderPath && !folderPathNorm) {
    return { filteredRows: rows, explicitTargetFolderId: null };
  }

  const rowById = new Map(rows.map((r) => [Number(r.id), r]));
  const childrenByParent = new Map();
  for (const r of rows) {
    const pid = r.parent_item_id ? Number(r.parent_item_id) : 0;
    if (!childrenByParent.has(pid)) childrenByParent.set(pid, []);
    childrenByParent.get(pid).push(r);
  }

  const targetRow = targetFolderId ? rowById.get(targetFolderId) : null;
  const resolvedFolderPath = String(targetRow?.full_path || folderPath || '');
  const resolvedFolderNorm = String(targetRow?.path_norm || folderPathNorm || normalizePathNorm(resolvedFolderPath)).replace(/\/+$/, '');

  const includedIds = new Set();
  if (targetFolderId) {
    const queue = [targetFolderId];
    while (queue.length > 0) {
      const cur = queue.shift();
      if (includedIds.has(cur)) continue;
      includedIds.add(cur);
      const kids = childrenByParent.get(cur) || [];
      for (const k of kids) {
        const kidId = Number(k.id);
        if (!includedIds.has(kidId)) queue.push(kidId);
      }
    }
  }

  const filtered = [];
  for (const r of rows) {
    const rid = Number(r.id);
    if (includedIds.has(rid)) {
      filtered.push(r);
      continue;
    }
    if (resolvedFolderPath && r.full_path && isPathInsideRoot(r.full_path, resolvedFolderPath)) {
      includedIds.add(rid);
      filtered.push(r);
      continue;
    }
    if (resolvedFolderNorm) {
      const rNorm = String(r.path_norm || normalizePathNorm(r.full_path || '')).replace(/\/+$/, '');
      if (rNorm && (rNorm === resolvedFolderNorm || rNorm.startsWith(`${resolvedFolderNorm}/`))) {
        includedIds.add(rid);
        filtered.push(r);
      }
    }
  }

  return {
    filteredRows: filtered,
    explicitTargetFolderId: targetFolderId
  };
}

function createDiskInspectionBudget(maxMs = 350, maxOps = 60) {
  const deadline = Date.now() + maxMs;
  const budget = {
    ops: 0,
    maxOps,
    deadline,
    exceeded: false,
    isExceeded() {
      if (budget.exceeded) return true;
      if (budget.ops >= budget.maxOps || Date.now() >= budget.deadline) {
        budget.exceeded = true;
        return true;
      }
      return false;
    }
  };
  return budget;
}

function collectPosterFetchTargets(sectionIdRaw = null, { includeEpisodes = false, relinkLocal = true, fast = false, dbOnly = false, maxDiskBudgetMs = 0, maxDiskOps = 0, fetchMode: rawFetchMode = 'missing_only', folderItemId = null, folderPath = '', folderPathNorm = '' } = {}) {
  const fetchMode = normalizePosterFetchMode(rawFetchMode);
  const secRows = db.prepare('SELECT * FROM sections').all();
  const secMap = new Map(secRows.map((s) => [Number(s.id), s]));
  const nonVisualTypes = new Set(['apps', 'downloads', 'articles', 'audio', 'gallery']);

  let targetSectionIds = null;
  let resolvedFolderId = folderItemId ? Number(folderItemId) : null;
  const rawStr = sectionIdRaw !== null && sectionIdRaw !== undefined ? String(sectionIdRaw).trim() : '';
  if (!resolvedFolderId && /^folder:\d+$/i.test(rawStr)) {
    resolvedFolderId = Number.parseInt(rawStr.slice(7), 10);
  }
  if (resolvedFolderId) {
    const fRow = db.prepare('SELECT id, section_id FROM library_items WHERE id = ?').get(resolvedFolderId);
    if (!fRow || !secMap.has(Number(fRow.section_id))) {
      return { error: 'المجلد الفرعي المحدد غير موجود في الفهرس.' };
    }
    targetSectionIds = [Number(fRow.section_id)];
  } else if (rawStr !== '' && rawStr.toLowerCase() !== 'all') {
    const parsedId = Number.parseInt(rawStr, 10);
    if (!Number.isInteger(parsedId) || !secMap.has(parsedId)) {
      return { error: 'القسم المحدد غير موجود.' };
    }
    targetSectionIds = getDescendantSectionIds(parsedId);
  } else {
    targetSectionIds = secRows
      .filter((s) => !nonVisualTypes.has(String(s.section_type || '').toLowerCase()))
      .map((s) => Number(s.id));
  }

  const budget = maxDiskBudgetMs > 0 || maxDiskOps > 0
    ? createDiskInspectionBudget(maxDiskBudgetMs || 350, maxDiskOps || 60)
    : null;
  const centralFileSet = listCentralPosterFilenamesSet();
  const posterCtx = buildSectionAndDefaultPosterContext(secRows, {
    targetSectionIds,
    budget,
    skipDiskRoots: Boolean(dbOnly)
  });

  if (!targetSectionIds.length) {
    return {
      fetchMode,
      missing: [],
      strictMissingCount: 0,
      inheritedCount: 0,
      validOwnCount: 0,
      existingCount: 0,
      skippedGenericCount: 0,
      relinkedLocalCount: 0,
      totalEligible: 0,
      fromIndexEstimate: false,
      inheritedSamples: [],
      posterCtx,
      duplicatePaths: new Set(),
      duplicateFingerprints: new Set()
    };
  }

  const ph = targetSectionIds.map(() => '?').join(', ');
  const allSectionRows = db.prepare(`
    SELECT id, section_id, parent_item_id, item_type, title, custom_title, raw_name, alt_titles,
           full_path, path_norm, custom_poster_path, selected_poster_path, disk_poster_path, release_year
    FROM library_items
    WHERE is_hidden = 0
      AND item_type IN ('folder', 'movie', 'video')
      AND section_id IN (${ph})
    ORDER BY latest_activity_ms DESC, id DESC
  `).all(...targetSectionIds);

  const rowById = new Map(allSectionRows.map((r) => [Number(r.id), r]));
  const folderHasMediaOrSubfolderChildren = new Set();
  for (const r of allSectionRows) {
    if (r.parent_item_id && (r.item_type === 'movie' || r.item_type === 'folder')) {
      folderHasMediaOrSubfolderChildren.add(Number(r.parent_item_id));
    }
  }
  const { filteredRows: rows, explicitTargetFolderId } = filterRowsToDeepFolderBranch(allSectionRows, {
    folderItemId: resolvedFolderId,
    folderPath,
    folderPathNorm
  });

  const eligibleRows = [];
  let skippedGenericCount = 0;
  for (const row of rows) {
    const sec = secMap.get(Number(row.section_id)) || null;
    const secTypeLow = String(sec?.section_type || '').toLowerCase();
    const isExplicitRootFolder = Boolean(explicitTargetFolderId && Number(row.id) === explicitTargetFolderId);
    if (!includeEpisodes && !isExplicitRootFolder && isSkippedEpisodeOrSeasonItem(row, sec, rowById)) {
      continue;
    }
    const displayTitle = String(row.custom_title || row.title || row.raw_name || '').trim();
    if (!displayTitle) continue;
    if (row.item_type === 'folder') {
      const genericCheck = isGenericCategoryFolderTitle(displayTitle, {
        sectionName: String(sec?.name || ''),
        itemType: 'folder'
      });
      if (genericCheck.isGeneric) {
        skippedGenericCount += 1;
        continue;
      }
      // In movie sections, folders that merely group child movies/sub-folders (e.g. "2026 هندي@", "دفعة يناير", "مترجم خاص") are structural containers, not standalone movies
      if ((secTypeLow === 'movies' || secTypeLow === 'movie') && folderHasMediaOrSubfolderChildren.has(Number(row.id))) {
        skippedGenericCount += 1;
        continue;
      }
    }
    eligibleRows.push({ row, sec, displayTitle });
  }

  // Pass 1: Resolve active poster ONCE per item (SQLite-first when budget exceeded so summary never hangs!)
  const pathTitleGroups = new Map();
  const fpTitleGroups = new Map();
  const initialActiveById = new Map();
  for (const entry of eligibleRows) {
    const active = resolveItemActivePosterFile(entry.row, { fast, dbOnly, centralFileSet, budget });
    initialActiveById.set(entry.row.id, active);
    if (!active.valid) continue;
    const cleanedCore = cleanMediaTitleForPosterSearch(entry.displayTitle).coreTitle.toLowerCase();
    const titleSig = cleanedCore.split(' ').slice(0, 2).join(' ') || entry.displayTitle.toLowerCase();
    const normKey = canonicalPathKey(normalizeDiskPath(active.filePath));
    if (normKey) {
      if (!pathTitleGroups.has(normKey)) pathTitleGroups.set(normKey, new Set());
      pathTitleGroups.get(normKey).add(titleSig);
    }
    if (active.fingerprint) {
      if (!fpTitleGroups.has(active.fingerprint)) fpTitleGroups.set(active.fingerprint, new Set());
      fpTitleGroups.get(active.fingerprint).add(titleSig);
    }
  }
  const duplicatePaths = new Set();
  for (const [k, set] of pathTitleGroups.entries()) {
    if (set.size >= 2) duplicatePaths.add(k);
  }
  const duplicateFingerprints = new Set();
  for (const [k, set] of fpTitleGroups.entries()) {
    if (set.size >= 2) duplicateFingerprints.add(k);
  }

  // Pass 2: Classify using preResolvedActive from Pass 1 (ZERO duplicate disk reads!)
  const targets = [];
  const inheritedSamples = [];
  let strictMissingCount = 0;
  let inheritedCount = 0;
  let validOwnCount = 0;
  let existingCount = 0;
  let relinkedLocalCount = 0;
  const relinkUpdates = [];

  for (const { row, sec, displayTitle } of eligibleRows) {
    const cls = classifyItemPosterStatus(row, sec, posterCtx, {
      fast,
      dbOnly,
      centralFileSet,
      budget,
      preResolvedActive: initialActiveById.get(row.id) || null,
      duplicatePaths,
      duplicateFingerprints
    });

    if (cls.status === 'missing') {
      strictMissingCount += 1;
    } else if (cls.status === 'inherited_or_fallback') {
      inheritedCount += 1;
      if (inheritedSamples.length < 8) {
        inheritedSamples.push({
          id: Number(row.id),
          title: displayTitle,
          cleanedTitle: cleanMediaTitleForPosterSearch(displayTitle).coreTitle,
          reason: cls.reason
        });
      }
    } else {
      validOwnCount += 1;
    }

    const shouldTarget =
      fetchMode === 'force_all'
        ? true
        : (fetchMode === 'replace_inherited'
          ? (cls.status === 'missing' || cls.status === 'inherited_or_fallback')
          : cls.status === 'missing');

    if (!shouldTarget) {
      existingCount += 1;
      if (relinkLocal && cls.relinkedPath && row.disk_poster_path !== cls.relinkedPath) {
        relinkUpdates.push({ id: row.id, path: cls.relinkedPath });
        relinkedLocalCount += 1;
      }
      continue;
    }

    const secType = String(sec?.section_type || '').toLowerCase();
    const secName = String(sec?.name || '');
    const parentRow = row.parent_item_id ? rowById.get(Number(row.parent_item_id)) : null;
    const parentTitle = parentRow
      ? String(parentRow.custom_title || parentRow.title || parentRow.raw_name || '').trim()
      : '';
    const altTitles = parseAltTitles(row.alt_titles || '');
    const contextBlob = `${displayTitle} ${secName} ${secType} ${parentTitle}`;
    const isExplicitMovieSection = secType === 'movies' || secType === 'movie';
    const isAnime = Boolean(ANIME_SECTION_OR_TITLE_RE.test(contextBlob));
    const isProgram = Boolean(
      !isAnime &&
      !isExplicitMovieSection &&
      PROGRAM_SECTION_OR_TITLE_RE.test(`${secName} ${secType} ${parentTitle} ${displayTitle}`)
    );
    const isSeries = Boolean(
      secType === 'series' ||
      isAnime ||
      isProgram ||
      (!isExplicitMovieSection && SERIES_SECTION_OR_TITLE_RE.test(`${displayTitle} ${secName} ${parentTitle}`)) ||
      (row.item_type === 'folder' && /مسلسل|موسم|انمي|أنمي|كرتون|كارتون|رمضان|برامج|برنامج|series|anime|program/i.test(`${displayTitle} ${secName} ${parentTitle}`))
    );
    const contentKind = resolvePosterContentKind({
      title: displayTitle,
      isSeries,
      isAnime,
      isProgram,
      sectionName: secName,
      sectionType: secType,
      parentTitle,
      itemType: row.item_type
    });

    targets.push({
      id: Number(row.id),
      sectionId: Number(row.section_id),
      sectionRow: sec,
      sectionName: secName,
      sectionType: secType,
      parentTitle,
      altTitles,
      itemType: row.item_type,
      title: displayTitle,
      full_path: row.full_path || '',
      custom_poster_path: row.custom_poster_path || '',
      disk_poster_path: row.disk_poster_path || '',
      selected_poster_path: row.selected_poster_path || '',
      posterStatus: cls.status,
      posterReason: cls.reason,
      isReplacingExisting: cls.status !== 'missing',
      isSeries,
      isAnime,
      isProgram,
      contentKind
    });
  }

  if (relinkUpdates.length > 0) {
    const updStmt = db.prepare('UPDATE library_items SET disk_poster_path = ? WHERE id = ?');
    const tx = db.transaction((list) => {
      for (const u of list) updStmt.run(u.path, u.id);
    });
    tx(relinkUpdates);
    invalidatePortalDataCaches({ bumpAssets: true });
  }

  return {
    fetchMode,
    missing: targets,
    strictMissingCount,
    inheritedCount,
    validOwnCount,
    existingCount,
    skippedGenericCount,
    relinkedLocalCount,
    totalEligible: targets.length + existingCount,
    fromIndexEstimate: Boolean(dbOnly || (budget && budget.exceeded)),
    inheritedSamples,
    posterCtx,
    duplicatePaths,
    duplicateFingerprints
  };
}

/**
 * Event-loop-yielding async target collector used exclusively inside background auto-fetch jobs.
 * Never blocks HTTP streaming, browsing, or progress polling even on 10,000+ item HDD libraries!
 */
async function collectPosterFetchTargetsAsync(sectionIdRaw = null, { includeEpisodes = false, fetchMode: rawFetchMode = 'missing_only', signal = null, onScanProgress = null, folderItemId = null, folderPath = '', folderPathNorm = '' } = {}) {
  const fetchMode = normalizePosterFetchMode(rawFetchMode);
  const secRows = db.prepare('SELECT * FROM sections').all();
  const secMap = new Map(secRows.map((s) => [Number(s.id), s]));
  const nonVisualTypes = new Set(['apps', 'downloads', 'articles', 'audio', 'gallery']);

  let targetSectionIds = null;
  let resolvedFolderId = folderItemId ? Number(folderItemId) : null;
  const rawStr = sectionIdRaw !== null && sectionIdRaw !== undefined ? String(sectionIdRaw).trim() : '';
  if (!resolvedFolderId && /^folder:\d+$/i.test(rawStr)) {
    resolvedFolderId = Number.parseInt(rawStr.slice(7), 10);
  }
  if (resolvedFolderId) {
    const fRow = db.prepare('SELECT id, section_id FROM library_items WHERE id = ?').get(resolvedFolderId);
    if (!fRow || !secMap.has(Number(fRow.section_id))) {
      return { error: 'المجلد الفرعي المحدد غير موجود في الفهرس.' };
    }
    targetSectionIds = [Number(fRow.section_id)];
  } else if (rawStr !== '' && rawStr.toLowerCase() !== 'all') {
    const parsedId = Number.parseInt(rawStr, 10);
    if (!Number.isInteger(parsedId) || !secMap.has(parsedId)) {
      return { error: 'القسم المحدد غير موجود.' };
    }
    targetSectionIds = getDescendantSectionIds(parsedId);
  } else {
    targetSectionIds = secRows
      .filter((s) => !nonVisualTypes.has(String(s.section_type || '').toLowerCase()))
      .map((s) => Number(s.id));
  }

  const centralFileSet = listCentralPosterFilenamesSet();
  const posterCtx = buildSectionAndDefaultPosterContext(secRows, {
    targetSectionIds,
    budget: createDiskInspectionBudget(1500, 150)
  });
  await new Promise((r) => setImmediate(r));

  if (!targetSectionIds.length) {
    return {
      fetchMode,
      missing: [],
      strictMissingCount: 0,
      inheritedCount: 0,
      validOwnCount: 0,
      existingCount: 0,
      skippedGenericCount: 0,
      relinkedLocalCount: 0,
      totalEligible: 0,
      inheritedSamples: [],
      posterCtx,
      duplicatePaths: new Set(),
      duplicateFingerprints: new Set()
    };
  }

  const ph = targetSectionIds.map(() => '?').join(', ');
  const allSectionRows = db.prepare(`
    SELECT id, section_id, parent_item_id, item_type, title, custom_title, raw_name, alt_titles,
           full_path, path_norm, custom_poster_path, selected_poster_path, disk_poster_path, release_year
    FROM library_items
    WHERE is_hidden = 0
      AND item_type IN ('folder', 'movie', 'video')
      AND section_id IN (${ph})
    ORDER BY latest_activity_ms DESC, id DESC
  `).all(...targetSectionIds);

  const rowById = new Map(allSectionRows.map((r) => [Number(r.id), r]));
  const folderHasMediaOrSubfolderChildren = new Set();
  for (const r of allSectionRows) {
    if (r.parent_item_id && (r.item_type === 'movie' || r.item_type === 'folder')) {
      folderHasMediaOrSubfolderChildren.add(Number(r.parent_item_id));
    }
  }
  const { filteredRows: rows, explicitTargetFolderId } = filterRowsToDeepFolderBranch(allSectionRows, {
    folderItemId: resolvedFolderId,
    folderPath,
    folderPathNorm
  });

  const eligibleRows = [];
  let skippedGenericCount = 0;
  for (let idx = 0; idx < rows.length; idx++) {
    if (idx > 0 && idx % 100 === 0) {
      if (signal && signal.aborted) return { aborted: true };
      await new Promise((r) => setImmediate(r));
    }
    const row = rows[idx];
    const sec = secMap.get(Number(row.section_id)) || null;
    const secTypeLow = String(sec?.section_type || '').toLowerCase();
    const isExplicitRootFolder = Boolean(explicitTargetFolderId && Number(row.id) === explicitTargetFolderId);
    if (!includeEpisodes && !isExplicitRootFolder && isSkippedEpisodeOrSeasonItem(row, sec, rowById)) continue;
    const displayTitle = String(row.custom_title || row.title || row.raw_name || '').trim();
    if (!displayTitle) continue;
    if (row.item_type === 'folder') {
      const genericCheck = isGenericCategoryFolderTitle(displayTitle, {
        sectionName: String(sec?.name || ''),
        itemType: 'folder'
      });
      if (genericCheck.isGeneric) {
        skippedGenericCount += 1;
        continue;
      }
      if ((secTypeLow === 'movies' || secTypeLow === 'movie') && folderHasMediaOrSubfolderChildren.has(Number(row.id))) {
        skippedGenericCount += 1;
        continue;
      }
    }
    eligibleRows.push({ row, sec, displayTitle });
  }

  // Pass 1 in yielding chunks of 30 so video streaming & UI polling never stall
  const pathTitleGroups = new Map();
  const fpTitleGroups = new Map();
  const initialActiveById = new Map();
  const CHUNK_SIZE = 30;
  for (let i = 0; i < eligibleRows.length; i++) {
    if (i > 0 && i % CHUNK_SIZE === 0) {
      if (signal && signal.aborted) return { aborted: true };
      if (typeof onScanProgress === 'function') {
        onScanProgress(i, eligibleRows.length);
      }
      await new Promise((r) => setImmediate(r));
    }
    const entry = eligibleRows[i];
    const active = resolveItemActivePosterFile(entry.row, { fast: true, centralFileSet });
    initialActiveById.set(entry.row.id, active);
    if (!active.valid) continue;
    const cleanedCore = cleanMediaTitleForPosterSearch(entry.displayTitle).coreTitle.toLowerCase();
    const titleSig = cleanedCore.split(' ').slice(0, 2).join(' ') || entry.displayTitle.toLowerCase();
    const normKey = canonicalPathKey(normalizeDiskPath(active.filePath));
    if (normKey) {
      if (!pathTitleGroups.has(normKey)) pathTitleGroups.set(normKey, new Set());
      pathTitleGroups.get(normKey).add(titleSig);
    }
    if (active.fingerprint) {
      if (!fpTitleGroups.has(active.fingerprint)) fpTitleGroups.set(active.fingerprint, new Set());
      fpTitleGroups.get(active.fingerprint).add(titleSig);
    }
  }

  const duplicatePaths = new Set();
  for (const [k, set] of pathTitleGroups.entries()) {
    if (set.size >= 2) duplicatePaths.add(k);
  }
  const duplicateFingerprints = new Set();
  for (const [k, set] of fpTitleGroups.entries()) {
    if (set.size >= 2) duplicateFingerprints.add(k);
  }

  const targets = [];
  let strictMissingCount = 0;
  let inheritedCount = 0;
  let validOwnCount = 0;
  let existingCount = 0;

  for (let i = 0; i < eligibleRows.length; i++) {
    if (i > 0 && i % 100 === 0) {
      if (signal && signal.aborted) return { aborted: true };
      await new Promise((r) => setImmediate(r));
    }
    const { row, sec, displayTitle } = eligibleRows[i];
    const cls = classifyItemPosterStatus(row, sec, posterCtx, {
      fast: true,
      centralFileSet,
      preResolvedActive: initialActiveById.get(row.id) || null,
      duplicatePaths,
      duplicateFingerprints
    });

    if (cls.status === 'missing') strictMissingCount += 1;
    else if (cls.status === 'inherited_or_fallback') inheritedCount += 1;
    else validOwnCount += 1;

    const shouldTarget =
      fetchMode === 'force_all'
        ? true
        : (fetchMode === 'replace_inherited'
          ? (cls.status === 'missing' || cls.status === 'inherited_or_fallback')
          : cls.status === 'missing');

    if (!shouldTarget) {
      existingCount += 1;
      continue;
    }

    const secType = String(sec?.section_type || '').toLowerCase();
    const secName = String(sec?.name || '');
    const parentRow = row.parent_item_id ? rowById.get(Number(row.parent_item_id)) : null;
    const parentTitle = parentRow
      ? String(parentRow.custom_title || parentRow.title || parentRow.raw_name || '').trim()
      : '';
    const altTitles = parseAltTitles(row.alt_titles || '');
    const contextBlob = `${displayTitle} ${secName} ${secType} ${parentTitle}`;
    const isExplicitMovieSection = secType === 'movies' || secType === 'movie';
    const isAnime = Boolean(ANIME_SECTION_OR_TITLE_RE.test(contextBlob));
    const isProgram = Boolean(
      !isAnime &&
      !isExplicitMovieSection &&
      PROGRAM_SECTION_OR_TITLE_RE.test(`${secName} ${secType} ${parentTitle} ${displayTitle}`)
    );
    const isSeries = Boolean(
      secType === 'series' ||
      isAnime ||
      isProgram ||
      (!isExplicitMovieSection && SERIES_SECTION_OR_TITLE_RE.test(`${displayTitle} ${secName} ${parentTitle}`)) ||
      (row.item_type === 'folder' && /مسلسل|موسم|انمي|أنمي|كرتون|كارتون|رمضان|برامج|برنامج|series|anime|program/i.test(`${displayTitle} ${secName} ${parentTitle}`))
    );
    const contentKind = resolvePosterContentKind({
      title: displayTitle,
      isSeries,
      isAnime,
      isProgram,
      sectionName: secName,
      sectionType: secType,
      parentTitle,
      itemType: row.item_type
    });

    targets.push({
      id: Number(row.id),
      sectionId: Number(row.section_id),
      sectionRow: sec,
      sectionName: secName,
      sectionType: secType,
      parentTitle,
      altTitles,
      itemType: row.item_type,
      title: displayTitle,
      full_path: row.full_path || '',
      custom_poster_path: row.custom_poster_path || '',
      disk_poster_path: row.disk_poster_path || '',
      selected_poster_path: row.selected_poster_path || '',
      posterStatus: cls.status,
      posterReason: cls.reason,
      isReplacingExisting: cls.status !== 'missing',
      isSeries,
      isAnime,
      isProgram,
      contentKind
    });
  }

  return {
    fetchMode,
    missing: targets,
    strictMissingCount,
    inheritedCount,
    validOwnCount,
    existingCount,
    skippedGenericCount,
    relinkedLocalCount: 0,
    totalEligible: targets.length + existingCount,
    inheritedSamples: [],
    posterCtx,
    duplicatePaths,
    duplicateFingerprints
  };
}

function canWritePosterInsideMediaFolder(targetFilePath, sectionRow) {
  if (!targetFilePath) return false;
  const normTarget = normalizeDiskPath(targetFilePath);
  if (!normTarget || isBlockedSystemPath(normTarget) || !isWithinAllowedEnvRoots(normTarget)) return false;
  const protectedDirs = getProtectedServerDirs();
  if (isSensitiveServerFile(normTarget, protectedDirs)) return false;
  const scanPaths = parseScanPaths(sectionRow?.scan_paths_json);
  if (scanPaths.length > 0) {
    const insideSection = scanPaths.some((root) => isPathInsideRoot(normTarget, root));
    if (!insideSection) return false;
  }
  return true;
}

function serializePosterFetchJob(job) {
  if (!job) return null;
  return {
    jobId: job.jobId,
    status: job.status,
    scope: job.scope || 'all',
    fetchMode: job.fetchMode || 'missing_only',
    sectionId: job.sectionId,
    folderItemId: job.folderItemId || null,
    folderPath: job.folderPath || '',
    level: Number(job.level || 0),
    sectionName: job.sectionName,
    saveMode: job.saveMode,
    percent: job.percent,
    processed: job.processed,
    total: job.total,
    fetched: job.fetched,
    replacedInherited: job.replacedInherited || 0,
    skippedExisting: job.skippedExisting,
    relinkedLocal: job.relinkedLocal,
    failed: job.failed,
    folderSaved: job.folderSaved,
    centralSaved: job.centralSaved,
    currentTitle: job.currentTitle,
    message: job.message,
    done: job.done,
    cancelled: job.cancelled,
    offlineDetected: job.offlineDetected,
    error: job.error || '',
    recentLogs: job.recentLogs.slice(-20),
    cacheVersion: queryCacheVersion,
    startedAt: job.startedAt,
    updatedAt: job.updatedAt
  };
}

app.get('/api/admin/posters/missing-summary', requireAdminAuth, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (!hasPermission(req.adminUser, 'sections') && !hasPermission(req.adminUser, 'items') && !hasPermission(req.adminUser, 'edit')) {
    return res.status(403).json({ error: 'ليس لديك صلاحية إدارة صور المحتوى.' });
  }
  const target = resolvePosterTargetSection({
    scope: req.query?.scope,
    sectionId: req.query?.sectionId,
    folderItemId: req.query?.folderItemId,
    sectionSlug: req.query?.sectionSlug,
    sectionPath: req.query?.sectionPath,
    folderPath: req.query?.folderPath
  });
  if (target.error) return res.status(404).json({ error: target.error });
  const fetchMode = normalizePosterFetchMode(req.query?.fetchMode);
  const summary = collectPosterFetchTargets(target.sectionId, {
    relinkLocal: false,
    fast: true,
    dbOnly: String(req.query?.dbOnly || '') === '1',
    maxDiskBudgetMs: 250,
    maxDiskOps: 40,
    fetchMode,
    folderItemId: target.folderItemId || null,
    folderPath: target.folderPath || '',
    folderPathNorm: target.folderPathNorm || ''
  });
  if (summary.error) return res.status(404).json({ error: summary.error });
  const activeJob = activePosterFetchJobId ? posterFetchJobs.get(activePosterFetchJobId) : null;
  return res.json({
    ok: true,
    scope: target.isAll ? 'all' : (target.isFolder ? 'folder' : 'section'),
    fetchMode,
    sectionId: target.sectionId,
    folderItemId: target.folderItemId || null,
    folderPath: target.folderPath || '',
    hierarchyPath: target.hierarchyPath || target.sectionName,
    level: Number(target.level || 0),
    sectionName: target.sectionName,
    missingCount: summary.missing.length,
    strictMissingCount: summary.strictMissingCount,
    inheritedCount: summary.inheritedCount,
    validOwnCount: summary.validOwnCount,
    existingCount: summary.existingCount,
    skippedGenericCount: summary.skippedGenericCount || 0,
    totalEligible: summary.totalEligible,
    fromIndexEstimate: Boolean(summary.fromIndexEstimate),
    sampleTitles: summary.missing.slice(0, 8).map((m) => ({
      id: m.id,
      title: m.title,
      cleanedTitle: cleanMediaTitleForPosterSearch(m.title, {
        isSeries: m.isSeries,
        isAnime: m.isAnime,
        isProgram: m.isProgram,
        sectionName: m.sectionName,
        sectionType: m.sectionType,
        parentTitle: m.parentTitle,
        altTitles: m.altTitles,
        itemType: m.itemType
      }).coreTitle,
      contentKind: m.contentKind,
      posterStatus: m.posterStatus,
      posterReason: m.posterReason
    })),
    inheritedSamples: summary.inheritedSamples || [],
    activeJob: activeJob && !activeJob.done ? serializePosterFetchJob(activeJob) : null
  });
});

app.get('/api/admin/posters/auto-fetch/active', requireAdminAuth, (_req, res) => {
  const activeJob = activePosterFetchJobId ? posterFetchJobs.get(activePosterFetchJobId) : null;
  return res.json({
    ok: true,
    activeJob: activeJob ? serializePosterFetchJob(activeJob) : null
  });
});

app.post('/api/admin/posters/auto-fetch', requireAdminAuth, (req, res) => {
  if (!hasPermission(req.adminUser, 'sections') && !hasPermission(req.adminUser, 'items') && !hasPermission(req.adminUser, 'edit')) {
    return res.status(403).json({ error: 'ليس لديك صلاحية جلب وتحديث صور المحتوى.' });
  }
  if (serverRuntime.restoreInProgress) {
    return res.status(409).json({ error: 'تتم حالياً استعادة نسخة احتياطية — يرجى الانتظار حتى انتهائها.' });
  }

  const running = activePosterFetchJobId ? posterFetchJobs.get(activePosterFetchJobId) : null;
  if (running && !running.done) {
    return res.status(409).json({
      error: 'توجد عملية جلب صور نشطة حالياً.',
      jobId: running.jobId,
      job: serializePosterFetchJob(running)
    });
  }

  const target = resolvePosterTargetSection({
    scope: req.body?.scope,
    sectionId: req.body?.sectionId,
    folderItemId: req.body?.folderItemId,
    sectionSlug: req.body?.sectionSlug,
    sectionPath: req.body?.sectionPath,
    folderPath: req.body?.folderPath
  });
  if (target.error) return res.status(404).json({ error: target.error });
  const sectionIdRaw = target.sectionId;
  const sectionName = target.sectionName;
  const rawSaveMode = String(req.body?.saveMode || 'both').trim().toLowerCase();
  const saveMode = ['central', 'folder', 'both'].includes(rawSaveMode) ? rawSaveMode : 'both';
  const fetchMode = normalizePosterFetchMode(req.body?.fetchMode);
  const maxItems = Math.min(500, Math.max(1, Number.parseInt(req.body?.limit || '200', 10) || 200));

  const jobId = `pfetch_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const abortController = new AbortController();

  const job = {
    jobId,
    status: 'running',
    scope: target.isAll ? 'all' : (target.isFolder ? 'folder' : 'section'),
    fetchMode,
    sectionId: sectionIdRaw,
    folderItemId: target.folderItemId || null,
    folderPath: target.folderPath || '',
    level: Number(target.level || 0),
    sectionName,
    saveMode,
    percent: 2,
    processed: 0,
    total: 0,
    fetched: 0,
    replacedInherited: 0,
    skippedExisting: 0,
    relinkedLocal: 0,
    failed: 0,
    folderSaved: 0,
    centralSaved: 0,
    currentTitle: '',
    message: `جاري فحص وتجهيز عناصر «${sectionName}» في الخلفية...`,
    done: false,
    cancelled: false,
    offlineDetected: false,
    error: '',
    recentLogs: [],
    abortController,
    startedAt: Date.now(),
    updatedAt: Date.now()
  };

  posterFetchJobs.set(jobId, job);
  prunePosterFetchJobs();
  activePosterFetchJobId = jobId;

  const actorName = req.adminUser.username;
  const tmdbApiKey = getSetting(db, 'tmdb_api_key', '') || process.env.TMDB_API_KEY || '';
  const omdbApiKey = getSetting(db, 'omdb_api_key', '') || process.env.OMDB_API_KEY || '';
  const fetchHooks = serverRuntime.posterFetchOptions || {};

  // Return 202 Accepted IMMEDIATELY (< 10ms, zero synchronous disk I/O on the HTTP thread!)
  setImmediate(async () => {
    let consecutiveOffline = 0;
    let newlyFetchedSinceFlush = 0;
    const updPosterStmt = db.prepare(`
      UPDATE library_items
      SET custom_poster_path = ?,
          disk_poster_path = ?,
          selected_poster_path = ?,
          updated_at = datetime('now')
      WHERE id = ?
    `);
    const relinkDiskStmt = db.prepare('UPDATE library_items SET disk_poster_path = ? WHERE id = ?');

    const pushLog = (entry) => {
      job.recentLogs.push(entry);
      if (job.recentLogs.length > 40) job.recentLogs.shift();
      try {
        logger.info('جلب بوستر تلقائي', {
          jobId,
          title: entry.title || '',
          contentKind: entry.contentKind || '',
          cleanedQuery: entry.cleanedQuery || '',
          source: entry.source || '',
          status: entry.status || '',
          reason: entry.reason || '',
          note: entry.note || ''
        });
      } catch (_logErr) {}
    };

    try {
      // Phase 1 (Background): Collect targets asynchronously in yielding chunks
      const targets = await collectPosterFetchTargetsAsync(sectionIdRaw, {
        fetchMode,
        folderItemId: target.folderItemId || null,
        folderPath: target.folderPath || '',
        folderPathNorm: target.folderPathNorm || '',
        signal: abortController.signal,
        onScanProgress: (scanned, totalRows) => {
          job.message = `جاري فحص فهرس «${sectionName}» (${scanned} / ${totalRows})...`;
          job.percent = Math.min(6, 2 + Math.round((scanned / Math.max(1, totalRows)) * 4));
          job.updatedAt = Date.now();
        }
      });

      if (targets.aborted || job.cancelled || abortController.signal.aborted) {
        job.cancelled = true;
        job.status = 'cancelled';
        job.message = 'تم إيقاف جلب الصور قبل بدء التحميل.';
        job.percent = 100;
        job.done = true;
        job.updatedAt = Date.now();
        return;
      }

      if (targets.error) {
        job.status = 'error';
        job.error = targets.error;
        job.message = targets.error;
        job.percent = 100;
        job.done = true;
        job.updatedAt = Date.now();
        return;
      }

      const queue = targets.missing.slice(0, maxItems);
      const jobPosterCtx = targets.posterCtx;
      const jobDupPaths = targets.duplicatePaths;
      const jobDupFingerprints = targets.duplicateFingerprints;

      job.total = queue.length;
      job.skippedExisting = targets.existingCount;
      job.relinkedLocal = targets.relinkedLocalCount;
      job.updatedAt = Date.now();

      if (queue.length === 0) {
        const emptyMsg = fetchMode === 'missing_only' && targets.inheritedCount > 0
          ? `لا توجد عناصر فارغة تماماً، لكن تم رصد ${targets.inheritedCount} عنصر بصورة موروثة من القسم/افتراضية — يمكنك اختيار وضع "استبدال الصور الموروثة من القسم/الافتراضية" لتحديثها.`
          : `جميع العناصر (${targets.existingCount}) تملك صوراً خاصة صالحة بالفعل — لا توجد صور تحتاج جلباً.`;
        job.status = 'done';
        job.message = emptyMsg;
        job.percent = 100;
        job.done = true;
        job.updatedAt = Date.now();
        return;
      }

      job.message = fetchMode === 'replace_inherited'
        ? `بدء جلب واستبدال الصور المفقودة والموروثة (${queue.length} عنصر من «${sectionName}»)...`
        : (fetchMode === 'force_all'
          ? `بدء إعادة جلب صور النطاق بالكامل (${queue.length} عنصر من «${sectionName}»)...`
          : `بدء جلب الصور المفقودة (${queue.length} عنصر من «${sectionName}»)...`);
      job.percent = 5;
      job.updatedAt = Date.now();

      // Phase 2 (Background): Strictly isolated single-worker queue (concurrency = 1) + traffic-aware rate limiting
      // so subscriber browsing & video streaming ALWAYS have full server priority
      const isDeterministicTestHooks = Boolean(fetchHooks && (fetchHooks.customProvider || fetchHooks.webFallbackProvider));
      const WORKER_CONCURRENCY = 1;
      const BASE_ITEM_DELAY_MS = isDeterministicTestHooks ? 15 : 320;
      let nextIdx = 0;

      const waitForCalmServerBeforeStep = async () => {
        if (isDeterministicTestHooks) {
          await new Promise((r) => setTimeout(r, BASE_ITEM_DELAY_MS));
          return;
        }
        let waitedMs = 0;
        const maxPauseMs = 2400;
        while (waitedMs < maxPauseMs && !job.cancelled && !abortController.signal.aborted) {
          const hasLiveBrowse = serverRuntime.activePortalRequests > 0 || (Date.now() - serverRuntime.lastPortalActivityAt < 1400);
          const hasActiveStreams = serverRuntime.activeStreams > 0;
          if (!hasLiveBrowse && !hasActiveStreams) break;
          const sliceMs = hasLiveBrowse ? 450 : 280;
          await new Promise((r) => setTimeout(r, sliceMs));
          waitedMs += sliceMs;
        }
        if (BASE_ITEM_DELAY_MS > 0 && !job.cancelled && !abortController.signal.aborted) {
          await new Promise((r) => setTimeout(r, BASE_ITEM_DELAY_MS));
        }
      };

      const processOneItem = async (item) => {
        if (job.cancelled || job.offlineDetected || abortController.signal.aborted || !db || serverRuntime.restoreInProgress) {
          return;
        }

        // Deep check inside background worker (respects fetchMode: missing_only / replace_inherited / force_all)
        if (fetchMode !== 'force_all') {
          const deepCheck = itemHasValidPosterNow(item, {
            fast: false,
            sectionRow: item.sectionRow,
            posterCtx: jobPosterCtx,
            replaceInherited: fetchMode === 'replace_inherited',
            duplicatePaths: jobDupPaths,
            duplicateFingerprints: jobDupFingerprints
          });
          if (deepCheck.hasPoster) {
            if (deepCheck.relinkedPath && item.disk_poster_path !== deepCheck.relinkedPath) {
              relinkDiskStmt.run(deepCheck.relinkedPath, item.id);
              job.relinkedLocal += 1;
              newlyFetchedSinceFlush += 1;
            }
            job.skippedExisting += 1;
            job.processed += 1;
            job.percent = Math.min(98, Math.max(5, Math.round((job.processed / queue.length) * 95)));
            job.updatedAt = Date.now();
            pushLog({ title: item.title, status: 'ok', contentKind: item.contentKind || '', note: 'تم تخطي العنصر (يملك صورة خاصة صالحة)' });
            return;
          }
        }

        const cleanedInfo = cleanMediaTitleForPosterSearch(item.title, {
          isSeries: item.isSeries,
          isAnime: item.isAnime,
          isProgram: item.isProgram,
          sectionName: item.sectionName || '',
          sectionType: item.sectionType || '',
          parentTitle: item.parentTitle || '',
          altTitles: item.altTitles || [],
          itemType: item.itemType
        });
        job.currentTitle = item.title;
        job.updatedAt = Date.now();
        job.message = `جاري البحث عن غلاف (${Math.min(queue.length, job.processed + 1)} / ${queue.length}): ${cleanedInfo.coreTitle || item.title}`;

        const resFetch = await fetchPosterImageOnline(
          {
            title: item.title,
            isSeries: item.isSeries,
            isAnime: item.isAnime,
            isProgram: item.isProgram,
            contentKind: item.contentKind,
            sectionName: item.sectionName || '',
            sectionType: item.sectionType || '',
            parentTitle: item.parentTitle || '',
            altTitles: item.altTitles || [],
            itemType: item.itemType
          },
          {
            timeoutMs: 4500,
            itemTimeoutMs: 14000,
            tmdbApiKey,
            omdbApiKey,
            signal: abortController.signal,
            customProvider: fetchHooks.customProvider || null,
            webFallbackProvider: fetchHooks.webFallbackProvider || null,
            customAliases: fetchHooks.customAliases || null,
            allowWebFallback: true,
            allowLocalhost: Boolean(fetchHooks.allowLocalhost)
          }
        );

        job.processed += 1;
        job.percent = Math.min(98, Math.max(5, Math.round((job.processed / queue.length) * 95)));
        job.updatedAt = Date.now();

        if (resFetch.reason === 'ABORTED') {
          job.cancelled = true;
          job.status = 'cancelled';
          return;
        }

        const logCleanedQuery = String(resFetch.cleanedQuery || resFetch.matchedQuery || cleanedInfo.coreTitle || '').trim();
        const logContentKind = String(resFetch.contentKind || item.contentKind || '').trim();

        if (resFetch.offline) {
          consecutiveOffline += 1;
          job.failed += 1;
          pushLog({
            title: item.title,
            status: 'offline',
            cleanedQuery: logCleanedQuery,
            contentKind: logContentKind,
            source: resFetch.source || '',
            reason: resFetch.reason || 'OFFLINE',
            note: resFetch.rejectReason || 'لا يوجد اتصال بالإنترنت'
          });
          if (consecutiveOffline >= 2) {
            job.offlineDetected = true;
            job.status = 'offline';
            job.message = 'تعذّر الاتصال بالإنترنت — تأكد من توفر اتصال بالإنترنت على جهاز السيرفر ثم أعد المحاولة.';
          }
          return;
        }
        consecutiveOffline = 0;

        if (!resFetch.ok || !resFetch.buffer) {
          job.failed += 1;
          const failNote = resFetch.rejectReason || formatRejectReasonAr(resFetch.reason);
          pushLog({
            title: item.title,
            status: 'not_found',
            cleanedQuery: logCleanedQuery,
            contentKind: logContentKind,
            source: resFetch.source || '',
            reason: resFetch.reason || 'NOT_FOUND',
            note: failNote
          });
          return;
        }

        // Double-check image magic bytes before writing to disk
        const checkImg = detectValidPosterImage(resFetch.buffer);
        if (!checkImg.ok) {
          job.failed += 1;
          pushLog({
            title: item.title,
            status: 'invalid',
            cleanedQuery: logCleanedQuery,
            contentKind: logContentKind,
            source: resFetch.source || '',
            reason: 'INVALID_IMAGE_MAGIC',
            note: 'الملف المحمّل ليس صورة صالحة'
          });
          return;
        }

        // Fetch fresh DB row so we never clobber concurrent manual edits
        const freshRow = db.prepare('SELECT id, custom_poster_path, disk_poster_path, selected_poster_path FROM library_items WHERE id = ?').get(item.id);
        if (!freshRow) return;

        const isReplacing = Boolean(item.isReplacingExisting || fetchMode !== 'missing_only');
        let savedCentralFile = freshRow.custom_poster_path || '';
        if (savedCentralFile) {
          const safeOld = path.basename(String(savedCentralFile).replace(/\\/g, '/'));
          if (!isValidImageFileOnDisk(path.join(activePostersDir, safeOld)) && !isValidImageFileOnDisk(path.join(POSTERS_DIR, safeOld))) {
            savedCentralFile = '';
          }
        }
        let savedFolderPath = freshRow.disk_poster_path && isValidImageFileOnDisk(freshRow.disk_poster_path) ? freshRow.disk_poster_path : '';
        let savedSelectedPath = freshRow.selected_poster_path && isValidImageFileOnDisk(freshRow.selected_poster_path) ? freshRow.selected_poster_path : '';
        let wroteAny = false;
        let folderFallbackNeeded = false;

        // 1) Save inside movie/series folder if requested ('folder' or 'both')
        if (saveMode === 'folder' || saveMode === 'both') {
          const folderTarget = resolveFolderPosterTargetPath(item, checkImg.ext);
          if (folderTarget && canWritePosterInsideMediaFolder(folderTarget, item.sectionRow)) {
            try {
              writeBufferAtomically(folderTarget, resFetch.buffer);
              savedFolderPath = folderTarget;
              savedSelectedPath = folderTarget;
              if (saveMode === 'folder' && isReplacing) {
                savedCentralFile = '';
              }
              job.folderSaved += 1;
              wroteAny = true;
            } catch (_writeErr) {
              if (saveMode === 'folder') folderFallbackNeeded = true;
            }
          } else if (saveMode === 'folder') {
            folderFallbackNeeded = true;
          }
        }

        // 2) Save inside central server posters directory if requested ('central', 'both', or safe fallback)
        if (saveMode === 'central' || saveMode === 'both' || folderFallbackNeeded) {
          try {
            const targetDir = getTargetPostersDir();
            const safeName = `auto_item_${item.id}_${Date.now()}_${crypto.randomBytes(3).toString('hex')}${checkImg.ext}`;
            writeBufferAtomically(path.join(targetDir, safeName), resFetch.buffer);
            savedCentralFile = safeName;
            job.centralSaved += 1;
            wroteAny = true;
          } catch (_centralErr) {
            /* handled below */
          }
        }

        if (wroteAny) {
          updPosterStmt.run(savedCentralFile, savedFolderPath, savedSelectedPath, item.id);
          job.fetched += 1;
          if (item.posterStatus === 'inherited_or_fallback') {
            job.replacedInherited += 1;
          }
          newlyFetchedSinceFlush += 1;
          const stageHint = resFetch.matchedStage && resFetch.matchedStage >= 3 && resFetch.matchedQuery
            ? ` (المرحلة ${resFetch.matchedStage}: ${resFetch.matchedQuery})`
            : '';
          const baseNote = folderFallbackNeeded
            ? 'تم الحفظ في البوسترات المركزية (المجلد للقراءة فقط)'
            : (item.posterStatus === 'inherited_or_fallback'
              ? 'تم استبدال الصورة الموروثة/الافتراضية بغلاف جديد'
              : 'تم التحميل والحفظ بنجاح');
          pushLog({
            title: item.title,
            status: 'ok',
            cleanedQuery: logCleanedQuery,
            contentKind: logContentKind,
            source: resFetch.source || 'web',
            stage: resFetch.matchedStage || 1,
            note: `${baseNote}${stageHint}`
          });
          if (newlyFetchedSinceFlush >= 8) {
            newlyFetchedSinceFlush = 0;
            // Silently refresh server browse/collage entries without bumping queryCacheVersion mid-job (prevents client reload storms)
            invalidateQueryCacheSilent('browse_');
            invalidateQueryCacheSilent('sec_collage:');
            invalidateQueryCacheSilent('central_poster_names:');
          }
        } else {
          job.failed += 1;
          pushLog({
            title: item.title,
            status: 'write_error',
            cleanedQuery: logCleanedQuery,
            contentKind: logContentKind,
            source: resFetch.source || '',
            reason: 'DISK_WRITE_ERROR',
            note: 'تعذّر حفظ ملف الصورة على القرص'
          });
        }
      };

      const runWorker = async () => {
        while (true) {
          if (job.cancelled || job.offlineDetected || abortController.signal.aborted || !db || serverRuntime.restoreInProgress) {
            if (!job.offlineDetected && !job.cancelled) {
              job.cancelled = true;
              job.status = 'cancelled';
              job.message = `تم إيقاف جلب الصور بعد معالجة ${job.processed} من ${job.total} عنصر (تم حفظ ${job.fetched} صورة).`;
            }
            return;
          }
          const myIdx = nextIdx;
          if (myIdx >= queue.length) return;
          nextIdx += 1;
          await processOneItem(queue[myIdx]);
          // Rate-limit & yield automatically whenever subscribers are browsing or streaming
          await waitForCalmServerBeforeStep();
        }
      };

      await Promise.all(Array.from({ length: WORKER_CONCURRENCY }, () => runWorker()));

      if (job.fetched > 0 || job.relinkedLocal > 0) {
        invalidatePortalDataCaches({ bumpAssets: true, clearFs: true });
      }

      if (!job.cancelled && !job.offlineDetected) {
        job.status = 'done';
        const replacedNote = job.replacedInherited > 0 ? ` (منها ${job.replacedInherited} استبدال لصورة قسم/افتراضية)` : '';
        job.message = `اكتمل جلب الصور — تم تنزيل ${job.fetched} صورة جديدة${replacedNote}، تخطي ${job.skippedExisting} صورة خاصة صالحة، تعذر العثور على ${job.failed}.`;
      }
      job.percent = 100;
      job.currentTitle = '';
      job.done = true;
      job.updatedAt = Date.now();

      try {
        logActivity(
          db,
          actorName,
          'جلب صور المحتوى تلقائياً',
          `القسم: ${sectionName} | الوضع: ${fetchMode} | وضع الحفظ: ${saveMode} | تم جلب: ${job.fetched} | استبدال موروثة: ${job.replacedInherited} | داخل المجلد: ${job.folderSaved} | مركزي: ${job.centralSaved} | تخطي: ${job.skippedExisting} | لم يُعثر: ${job.failed}`
        );
      } catch (_logErr) { /* non-fatal */ }
    } catch (err) {
      job.status = 'error';
      job.error = err && err.message ? err.message : 'حدث خطأ أثناء جلب الصور.';
      job.message = `فشل جلب الصور: ${job.error}`;
      job.done = true;
      job.percent = 100;
      job.updatedAt = Date.now();
    } finally {
      if (activePosterFetchJobId === jobId) {
        activePosterFetchJobId = '';
      }
    }
  });

  return res.status(202).json({
    ok: true,
    async: true,
    jobId,
    job: serializePosterFetchJob(job)
  });
});

app.get('/api/admin/posters/auto-fetch/progress/:jobId', requireAdminAuth, (req, res) => {
  const job = posterFetchJobs.get(String(req.params.jobId || ''));
  if (!job) return res.status(404).json({ error: 'لم يتم العثور على مهمة جلب الصور المطلوبة.' });
  return res.json(serializePosterFetchJob(job));
});

app.post('/api/admin/posters/auto-fetch/cancel/:jobId', requireAdminAuth, (req, res) => {
  const job = posterFetchJobs.get(String(req.params.jobId || ''));
  if (!job) return res.status(404).json({ error: 'لم يتم العثور على مهمة جلب الصور المطلوبة.' });
  if (!job.done) {
    job.cancelled = true;
    try { job.abortController.abort(); } catch (_e) {}
    job.message = 'جاري إيقاف عملية جلب الصور...';
    job.updatedAt = Date.now();
  }
  return res.json({ ok: true, job: serializePosterFetchJob(job) });
});

function sanitizeSectionScanPaths(rawInput) {
  const list = Array.isArray(rawInput)
    ? rawInput
    : (typeof rawInput === 'string' ? rawInput.split(/[\r\n;]+/) : []);
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const norm = normalizeDiskPath(String(item || '').trim());
    if (!norm || isBlockedSystemPath(norm)) continue;
    const dedupKey = norm.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    out.push(norm);
  }
  return out;
}

const activeSectionSyncJobs = new Map();
function enqueueSectionBackgroundSync(sectionRow, { actorName = 'system', reason = 'section_save', forceFullScan = false } = {}) {
  if (!sectionRow || !sectionRow.id) return '';
  if (serverRuntime.restoreInProgress) return '';
  const secId = Number(sectionRow.id);
  const existingJobId = activeSectionSyncJobs.get(secId);
  if (existingJobId) {
    const existing = syncProgressJobs.get(existingJobId);
    if (existing && !existing.done) return existingJobId;
  }

  const jobId = `secsync_${secId}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  activeSectionSyncJobs.set(secId, jobId);
  const paths = parseScanPaths(sectionRow.scan_paths_json);
  setSyncJobProgress(jobId, {
    stage: 'start',
    percent: 12,
    processedSections: 0,
    totalSections: 1,
    currentSection: sectionRow.name || '',
    message: `جاري فحص مسارات القسم «${sectionRow.name}» (${paths.length} مسار) في الخلفية...`,
    done: false,
    error: '',
    result: null
  });

  setImmediate(async () => {
    const startedAt = Date.now();
    try {
      if (!db || serverRuntime.restoreInProgress) {
        setSyncJobProgress(jobId, { stage: 'done', percent: 100, message: 'تم تأجيل الفحص أثناء استعادة قاعدة البيانات.', done: true });
        return;
      }
      const freshSec = db.prepare('SELECT * FROM sections WHERE id = ?').get(secId);
      if (!freshSec) {
        setSyncJobProgress(jobId, { stage: 'done', percent: 100, message: 'تم إلغاء الفحص (القسم غير موجود).', done: true });
        return;
      }
      setSyncJobProgress(jobId, {
        stage: 'scanning',
        percent: 38,
        currentSection: freshSec.name,
        message: `جاري فحص مجلدات القسم «${freshSec.name}»...`
      });
      await new Promise((resolve) => setImmediate(resolve));
      const summary = syncSection(db, freshSec, { logger, forceFullScan });

      const hasChanges = Boolean(summary.changed || summary.addedCount > 0 || summary.updatedCount > 0 || summary.removedCount > 0 || forceFullScan);
      if (hasChanges) {
        setSyncJobProgress(jobId, {
          stage: 'relink',
          percent: 85,
          currentSection: freshSec.name,
          message: `جاري تحديث الصور والفهارس للقسم «${freshSec.name}»...`
        });
        try {
          await relinkRestoredPostersInDbAsync(db, activePostersDir, POSTERS_DIR);
        } catch (_relinkErr) { /* non-fatal */ }
      }
      invalidatePortalDataCaches({ bumpAssets: hasChanges });

      logActivity(
        db,
        actorName,
        reason === 'section_manual_sync' ? 'مزامنة قسم' : 'مزامنة قسم تلقائية بالخلفية',
        `${freshSec.name}: ${summary.moviesIndexed || 0} فيلم، ${summary.foldersIndexed || 0} مجلد، ${summary.filesIndexed || 0} ملف (جديد: ${summary.addedCount || 0}، محدّث: ${summary.updatedCount || 0}، مطابق: ${summary.unchangedCount || 0})`
      );
      if (Number(summary.addedCount || 0) > 0) {
        notificationsService.notifyNewContentPublished({
          title: freshSec.name,
          sectionName: freshSec.name,
          sectionId: freshSec.id,
          createdBy: actorName,
          isAutoScan: true,
          count: Number(summary.addedCount)
        });
      }
      const durationMs = Date.now() - startedAt;
      setSyncJobProgress(jobId, {
        stage: 'done',
        percent: 100,
        processedSections: 1,
        totalSections: 1,
        currentSection: freshSec.name,
        addedCount: Number(summary.addedCount || 0),
        updatedCount: Number(summary.updatedCount || 0),
        unchangedCount: Number(summary.unchangedCount || 0),
        removedCount: Number(summary.removedCount || 0),
        message: `اكتمل فحص «${freshSec.name}» خلال ${durationMs}ms — جديد: ${summary.addedCount || 0}، محدّث: ${summary.updatedCount || 0}، مطابق: ${summary.unchangedCount || 0}`,
        done: true,
        error: '',
        result: { ok: true, sectionId: secId, summary, cacheVersion: queryCacheVersion }
      });
    } catch (err) {
      const errMsg = err && err.message ? err.message : 'فشل فحص مسارات القسم.';
      logger.error('فشل فحص القسم في الخلفية', err, { sectionId: secId, actor: actorName });
      setSyncJobProgress(jobId, { stage: 'error', percent: 100, message: errMsg, done: true, error: errMsg });
    } finally {
      if (activeSectionSyncJobs.get(secId) === jobId) {
        activeSectionSyncJobs.delete(secId);
      }
    }
  });

  return jobId;
}

app.post('/api/admin/sections', requireAdminAuth, requirePermission('sections'), (req, res) => {
  const name = String(req.body?.name || '').trim();
  if (!name) return res.status(400).json({ error: 'اسم القسم مطلوب.' });

  const parentId = req.body?.parentId ? Number.parseInt(req.body.parentId, 10) : null;
  if (parentId !== null) {
    if (!Number.isInteger(parentId) || parentId <= 0) {
      return res.status(400).json({ error: 'معرّف القسم الأب غير صالح.' });
    }
    const parentRow = db.prepare('SELECT id FROM sections WHERE id = ?').get(parentId);
    if (!parentRow) return res.status(404).json({ error: 'القسم الأب المحدد غير موجود.' });
  }

  const sectionType = String(req.body?.sectionType || 'main').trim().slice(0, 40) || 'main';
  const subtitle = String(req.body?.subtitle || '').trim().slice(0, 180);
  const gradient = String(req.body?.gradient || 'from-sky-700 via-slate-900 to-slate-950').trim().slice(0, 120);
  const icon = String(req.body?.icon || 'folder').trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40) || 'folder';
  const scanPaths = sanitizeSectionScanPaths(req.body?.scanPaths);
  const autoScanEnabled = req.body?.autoScanEnabled !== false ? 1 : 0;
  const contentMode = ['auto', 'manual', 'both'].includes(req.body?.contentMode) ? req.body.contentMode : 'both';
  const viewSpeedKbps = clampSpeedKbps(req.body?.streamSpeedKbps ?? req.body?.viewSpeedKbps);
  const downloadSpeedKbps = clampSpeedKbps(req.body?.downloadSpeedKbps);
  let allowDownloads = 1;
  if (req.body?.allowDownloads !== undefined) {
    allowDownloads = req.body.allowDownloads ? 1 : 0;
  } else if (parentId) {
    const parentRow = db.prepare('SELECT id, parent_id, name, allow_downloads FROM sections WHERE id = ?').get(parentId);
    allowDownloads = resolveSectionDownloadAllowance(db, parentRow).allowed ? 1 : 0;
  }
  const isHidden = req.body?.isHidden ? 1 : 0;
  const canSetAcl = isRootAdminRole(req.adminUser.role) || hasPermission(req.adminUser, 'users');
  const allowedPublishers = canSetAcl ? sanitizeAclList(req.body?.allowedPublishers) : [];
  const allowedEditors = canSetAcl ? sanitizeAclList(req.body?.allowedEditors) : [];

  let posterFile = '';
  if (req.body?.posterFileName) {
    try { posterFile = resolveUploadedPosterFileName(req.body.posterFileName); }
    catch (err) { return res.status(400).json({ error: err.message }); }
  } else if (req.body?.posterDataUrl) {
    try { posterFile = saveBase64Poster(req.body.posterDataUrl, 'sec'); }
    catch (err) { return res.status(400).json({ error: err.message }); }
  }

  let created = null;
  const saveTx = db.transaction(() => {
    const maxSortRow = parentId
      ? db.prepare('SELECT COALESCE(MAX(sort_order), -1) AS m FROM sections WHERE parent_id = ?').get(parentId)
      : db.prepare('SELECT COALESCE(MAX(sort_order), -1) AS m FROM sections WHERE parent_id IS NULL').get();

    const inserted = db.prepare(`
      INSERT INTO sections (
        parent_id, name, subtitle, section_type, poster_path, gradient, icon,
        scan_paths_json, auto_scan_enabled, content_mode,
        view_speed_kbps, download_speed_kbps, allow_downloads, is_hidden, sort_order,
        allowed_publishers_json, allowed_editors_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      parentId, name, subtitle, sectionType, posterFile, gradient, icon,
      JSON.stringify(scanPaths), autoScanEnabled, contentMode,
      viewSpeedKbps, downloadSpeedKbps, allowDownloads, isHidden,
      Number(maxSortRow?.m ?? -1) + 1,
      JSON.stringify(allowedPublishers),
      JSON.stringify(allowedEditors)
    );
    created = db.prepare('SELECT * FROM sections WHERE id = ?').get(inserted.lastInsertRowid);
    logActivity(db, req.adminUser.username, 'إنشاء قسم جديد', name);
  });
  saveTx();

  invalidatePortalDataCaches({ bumpAssets: Boolean(posterFile) });

  // Decouple folder scanning from HTTP save: run scan in background by default so save returns immediately
  let syncSummary = null;
  let syncJobId = '';
  const wantSyncNow = String(req.query?.sync || '') === '1' || req.body?.syncNow === true;
  if (autoScanEnabled && contentMode !== 'manual' && scanPaths.length > 0) {
    if (wantSyncNow) {
      syncSummary = syncSection(db, created, { logger });
      invalidatePortalDataCaches({ bumpAssets: true });
    } else {
      syncJobId = enqueueSectionBackgroundSync(created, {
        actorName: req.adminUser.username,
        reason: 'section_create'
      });
    }
  }

  res.status(201).json({
    ok: true,
    section: serializeSectionCard(created, true, req.adminUser, { skipDiskPosterProbe: true }),
    syncSummary,
    backgroundSync: {
      started: Boolean(syncJobId),
      jobId: syncJobId
    },
    cacheVersion: queryCacheVersion
  });
});

app.put('/api/admin/sections/reorder', requireAdminAuth, requirePermission('sections'), (req, res) => {
  const orderedIds = Array.isArray(req.body?.orderedIds)
    ? req.body.orderedIds.map((x) => Number.parseInt(x, 10)).filter((n) => Number.isInteger(n) && n > 0)
    : [];
  if (orderedIds.length === 0) {
    return res.status(400).json({ error: 'قائمة ترتيب الأقسام فارغة.' });
  }
  const tx = db.transaction(() => {
    const upd = db.prepare("UPDATE sections SET sort_order = ?, updated_at = datetime('now') WHERE id = ?");
    orderedIds.forEach((secId, idx) => upd.run(idx, secId));
    logActivity(db, req.adminUser.username, 'إعادة ترتيب الأقسام', `تم تحديث ترتيب ${orderedIds.length} قسم`);
  });
  tx();
  invalidatePortalDataCaches();
  res.json({ ok: true, orderedCount: orderedIds.length, cacheVersion: queryCacheVersion });
});

app.put('/api/admin/sections/:id', requireAdminAuth, requirePermission('sections'), (req, res) => {
  const id = Number.parseInt(req.params.id, 10);
  const sec = db.prepare('SELECT * FROM sections WHERE id = ?').get(id);
  if (!sec) return res.status(404).json({ error: 'القسم غير موجود.' });
  if (!canUserEditInSection(req.adminUser, sec)) {
    return res.status(403).json({ error: 'ليس لديك صلاحية تعديل هذا القسم.' });
  }

  let parentId = sec.parent_id;
  if (req.body?.parentId !== undefined) {
    const rawPid = req.body.parentId;
    if (rawPid === null || rawPid === '' || rawPid === 0 || rawPid === '0') {
      parentId = null;
    } else {
      const parsedPid = Number.parseInt(rawPid, 10);
      if (!Number.isInteger(parsedPid) || parsedPid <= 0) {
        return res.status(400).json({ error: 'معرّف القسم الأب غير صالح.' });
      }
      if (wouldCreateSectionCycle(id, parsedPid)) {
        return res.status(400).json({ error: 'لا يمكن نقل القسم داخل نفسه أو داخل أحد أقسامه الفرعية.' });
      }
      const parentExists = db.prepare('SELECT id FROM sections WHERE id = ?').get(parsedPid);
      if (!parentExists) return res.status(404).json({ error: 'القسم الأب المحدد غير موجود.' });
      parentId = parsedPid;
    }
  }

  const name = req.body?.name !== undefined ? String(req.body.name).trim() || sec.name : sec.name;
  const subtitle = req.body?.subtitle !== undefined ? String(req.body.subtitle).trim().slice(0, 180) : sec.subtitle;
  const sectionType = req.body?.sectionType !== undefined ? (String(req.body.sectionType).trim().slice(0, 40) || sec.section_type) : sec.section_type;
  const gradient = req.body?.gradient !== undefined ? String(req.body.gradient).trim().slice(0, 120) : sec.gradient;
  const icon = req.body?.icon !== undefined
    ? (String(req.body.icon).trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40) || sec.icon)
    : sec.icon;
  const prevScanPaths = parseScanPaths(sec.scan_paths_json);
  const scanPaths = (Array.isArray(req.body?.scanPaths) || typeof req.body?.scanPaths === 'string')
    ? sanitizeSectionScanPaths(req.body.scanPaths)
    : prevScanPaths;
  const autoScanEnabled = req.body?.autoScanEnabled !== undefined ? (req.body.autoScanEnabled ? 1 : 0) : sec.auto_scan_enabled;
  const contentMode = ['auto', 'manual', 'both'].includes(req.body?.contentMode) ? req.body.contentMode : sec.content_mode;
  const rawStreamSpeed = req.body?.streamSpeedKbps !== undefined ? req.body.streamSpeedKbps : req.body?.viewSpeedKbps;
  const viewSpeedKbps = rawStreamSpeed !== undefined ? clampSpeedKbps(rawStreamSpeed) : clampSpeedKbps(sec.view_speed_kbps);
  const downloadSpeedKbps = req.body?.downloadSpeedKbps !== undefined ? clampSpeedKbps(req.body.downloadSpeedKbps) : clampSpeedKbps(sec.download_speed_kbps);
  const allowDownloads = req.body?.allowDownloads !== undefined ? (req.body.allowDownloads ? 1 : 0) : sec.allow_downloads;
  const isHidden = req.body?.isHidden !== undefined ? (req.body.isHidden ? 1 : 0) : sec.is_hidden;

  const canSetAcl = isRootAdminRole(req.adminUser.role) || hasPermission(req.adminUser, 'users');
  const allowedPublishers = (canSetAcl && Array.isArray(req.body?.allowedPublishers))
    ? sanitizeAclList(req.body.allowedPublishers)
    : parseSectionAcl(sec.allowed_publishers_json);
  const allowedEditors = (canSetAcl && Array.isArray(req.body?.allowedEditors))
    ? sanitizeAclList(req.body.allowedEditors)
    : parseSectionAcl(sec.allowed_editors_json);

  let posterFile = sec.poster_path || '';
  let posterChanged = false;
  if (req.body?.clearPoster && posterFile) {
    deletePosterFile(posterFile);
    posterFile = '';
    posterChanged = true;
  }
  if (req.body?.posterFileName) {
    try {
      const saved = resolveUploadedPosterFileName(req.body.posterFileName);
      if (posterFile && posterFile !== saved) deletePosterFile(posterFile);
      posterFile = saved;
      posterChanged = true;
    } catch (err) {
      return res.status(400).json({ error: err.message });
    }
  } else if (req.body?.posterDataUrl) {
    try {
      const saved = saveBase64Poster(req.body.posterDataUrl, `sec${id}`);
      if (posterFile && posterFile !== saved) deletePosterFile(posterFile);
      posterFile = saved;
      posterChanged = true;
    } catch (err) {
      return res.status(400).json({ error: err.message });
    }
  }

  let updated = null;
  const updateTx = db.transaction(() => {
    db.prepare(`
      UPDATE sections SET
        parent_id = ?, name = ?, subtitle = ?, section_type = ?, poster_path = ?, gradient = ?, icon = ?,
        scan_paths_json = ?, auto_scan_enabled = ?, content_mode = ?,
        view_speed_kbps = ?, download_speed_kbps = ?, allow_downloads = ?, is_hidden = ?,
        allowed_publishers_json = ?, allowed_editors_json = ?,
        updated_at = datetime('now')
      WHERE id = ?
    `).run(
      parentId, name, subtitle, sectionType, posterFile, gradient, icon,
      JSON.stringify(scanPaths), autoScanEnabled, contentMode,
      viewSpeedKbps, downloadSpeedKbps, allowDownloads, isHidden,
      JSON.stringify(allowedPublishers), JSON.stringify(allowedEditors),
      id
    );
    updated = db.prepare('SELECT * FROM sections WHERE id = ?').get(id);
    logActivity(db, req.adminUser.username, 'تعديل قسم', name);
  });
  updateTx();

  invalidatePortalDataCaches({ bumpAssets: posterChanged });

  // Trigger non-blocking background scan if scanPaths / auto-scan / contentMode changed (never blocks HTTP save)
  const pathsChanged = JSON.stringify(prevScanPaths) !== JSON.stringify(scanPaths);
  const scanEnabledNow = Boolean(autoScanEnabled && contentMode !== 'manual' && scanPaths.length > 0);
  const shouldTriggerBgScan = scanEnabledNow && (
    pathsChanged ||
    (!sec.auto_scan_enabled && autoScanEnabled) ||
    (sec.content_mode === 'manual' && contentMode !== 'manual') ||
    req.body?.triggerBackgroundSync === true
  );
  let syncJobId = '';
  if (shouldTriggerBgScan && req.body?.skipBackgroundSync !== true) {
    syncJobId = enqueueSectionBackgroundSync(updated, {
      actorName: req.adminUser.username,
      reason: 'section_update'
    });
  }

  res.json({
    ok: true,
    section: serializeSectionCard(updated, true, req.adminUser, { skipDiskPosterProbe: true }),
    backgroundSync: {
      started: Boolean(syncJobId),
      jobId: syncJobId
    },
    cacheVersion: queryCacheVersion
  });
});

// Real server-side speed test endpoint for /admin/sections (uses exact same Token Bucket throttler)
app.get('/api/admin/sections/:id/speed-test', requireAdminAuth, requirePermission('sections'), (req, res) => {
  const id = Number.parseInt(req.params.id, 10);
  if (!Number.isFinite(id)) return res.status(400).json({ error: 'معرّف القسم غير صالح.' });
  const sec = db.prepare('SELECT * FROM sections WHERE id = ?').get(id);
  if (!sec) return res.status(404).json({ error: 'القسم غير موجود.' });

  const mode = String(req.query.mode || 'stream').toLowerCase() === 'download' ? 'download' : 'view';
  const speedInfo = resolveEffectiveSpeedLimit(sec, mode, null);
  const rateKbps = speedInfo.rateKbps;

  const requestedBytes = Number.parseInt(String(req.query.bytes || '0'), 10);
  const defaultBytes = rateKbps > 0
    ? Math.min(256 * 1024, Math.max(32 * 1024, Math.round(rateKbps * 1024 * 0.85)))
    : 256 * 1024;
  const totalBytes = Number.isFinite(requestedBytes) && requestedBytes >= 16 * 1024
    ? Math.min(512 * 1024, requestedBytes)
    : defaultBytes;

  res.status(200);
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Content-Length', String(totalBytes));
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Speed-Limit-Kbps', String(rateKbps));
  res.setHeader('X-Speed-Limit-Mode', mode === 'download' ? 'download' : 'stream');
  res.setHeader('X-Speed-Limit-Source', speedInfo.source);
  res.setHeader('X-Test-Bytes', String(totalBytes));

  let remaining = totalBytes;
  const fillChunk = Buffer.alloc(16 * 1024, 0x4b);
  const sourceStream = new Readable({
    read() {
      if (remaining <= 0) {
        this.push(null);
        return;
      }
      const take = Math.min(fillChunk.length, remaining);
      remaining -= take;
      this.push(take === fillChunk.length ? fillChunk : fillChunk.subarray(0, take));
    }
  });

  return pipeWithOptionalThrottle(sourceStream, res, req, rateKbps);
});

app.post('/api/admin/sections/:id/reorder', requireAdminAuth, requirePermission('sections'), (req, res) => {
  const id = Number.parseInt(req.params.id, 10);
  const direction = req.body?.direction === 'up' ? -1 : 1;
  const sec = db.prepare('SELECT * FROM sections WHERE id = ?').get(id);
  if (!sec) return res.status(404).json({ error: 'القسم غير موجود.' });

  const siblings = sec.parent_id
    ? db.prepare('SELECT id, sort_order FROM sections WHERE parent_id = ? ORDER BY sort_order ASC, id ASC').all(sec.parent_id)
    : db.prepare('SELECT id, sort_order FROM sections WHERE parent_id IS NULL ORDER BY sort_order ASC, id ASC').all();

  const idx = siblings.findIndex((s) => s.id === id);
  const targetIdx = idx + direction;
  if (idx >= 0 && targetIdx >= 0 && targetIdx < siblings.length) {
    const temp = siblings[idx];
    siblings[idx] = siblings[targetIdx];
    siblings[targetIdx] = temp;
    const tx = db.transaction(() => {
      const upd = db.prepare('UPDATE sections SET sort_order = ? WHERE id = ?');
      siblings.forEach((s, i) => upd.run(i, s.id));
    });
    tx();
    invalidatePortalDataCaches();
  }
  res.json({ ok: true, cacheVersion: queryCacheVersion });
});

app.post('/api/admin/sections/:id/sync', requireAdminAuth, requirePermission('sections'), (req, res) => {
  const id = Number.parseInt(req.params.id, 10);
  const sec = db.prepare('SELECT * FROM sections WHERE id = ?').get(id);
  if (!sec) return res.status(404).json({ error: 'القسم غير موجود.' });
  const forceFullScan = String(req.query?.force || '') === '1' || req.body?.forceFullScan === true;
  const wantAsync = String(req.query?.async || '') === '1' || req.body?.async === true || String(req.headers['x-sync-async'] || '') === '1';

  if (wantAsync) {
    if (serverRuntime.restoreInProgress) {
      return res.status(409).json({ error: 'لا يمكن تشغيل الفحص أثناء استعادة نسخة احتياطية.' });
    }
    const jobId = enqueueSectionBackgroundSync(sec, {
      actorName: req.adminUser.username,
      reason: 'section_manual_sync',
      forceFullScan
    });
    return res.status(202).json({ ok: true, async: true, jobId, sectionId: sec.id });
  }

  const summary = syncSection(db, sec, { logger, forceFullScan });
  const hasChanges = Boolean(summary.changed || summary.addedCount > 0 || summary.updatedCount > 0 || summary.removedCount > 0 || forceFullScan);
  invalidatePortalDataCaches({ bumpAssets: hasChanges });
  logActivity(
    db,
    req.adminUser.username,
    'مزامنة قسم',
    `${sec.name}: ${summary.moviesIndexed || 0} فيلم، ${summary.foldersIndexed || 0} مجلد، ${summary.filesIndexed || 0} ملف (جديد: ${summary.addedCount || 0}، محدّث: ${summary.updatedCount || 0}، مطابق: ${summary.unchangedCount || 0})`
  );
  if (Number(summary.addedCount || 0) > 0) {
    notificationsService.notifyNewContentPublished({
      title: sec.name,
      sectionName: sec.name,
      sectionId: sec.id,
      createdBy: req.adminUser.displayName || req.adminUser.username,
      isAutoScan: true,
      count: Number(summary.addedCount)
    });
  }
  res.json({ ok: true, summary, cacheVersion: queryCacheVersion });
});

app.post('/api/admin/sections/auto-discover', requireAdminAuth, requirePermission('sections'), (req, res) => {
  const norm = normalizeDiskPath(req.body?.rootPath || '');
  const parentId = req.body?.parentId ? Number.parseInt(req.body.parentId, 10) : null;
  const sectionType = String(req.body?.sectionType || 'mixed');

  if (!norm || isBlockedSystemPath(norm) || !fs.existsSync(norm) || !fs.statSync(norm).isDirectory()) {
    return res.status(400).json({ error: 'يرجى تحديد مسار مجلد صالح على القرص لاكتشاف الأقسام تلقائياً.' });
  }

  const entries = fs.readdirSync(norm, { withFileTypes: true }).filter((e) => e.isDirectory() && !shouldIgnoreEntry(e.name));
  let createdCount = 0;

  const tx = db.transaction(() => {
    const maxSortRow = parentId
      ? db.prepare('SELECT COALESCE(MAX(sort_order), -1) AS m FROM sections WHERE parent_id = ?').get(parentId)
      : db.prepare('SELECT COALESCE(MAX(sort_order), -1) AS m FROM sections WHERE parent_id IS NULL').get();
    let order = Number(maxSortRow?.m ?? -1) + 1;

    for (const entry of entries) {
      const subPath = normalizeDiskPath(path.join(norm, entry.name));
      const cleanName = cleanDisplayTitle(entry.name, true);
      const exists = parentId
        ? db.prepare('SELECT id FROM sections WHERE parent_id = ? AND LOWER(name) = LOWER(?)').get(parentId, cleanName)
        : db.prepare('SELECT id FROM sections WHERE parent_id IS NULL AND LOWER(name) = LOWER(?)').get(cleanName);
      if (exists) continue;

      db.prepare(`
        INSERT INTO sections (parent_id, name, subtitle, section_type, scan_paths_json, auto_scan_enabled, content_mode, sort_order)
        VALUES (?, ?, ?, ?, ?, 1, 'both', ?)
      `).run(parentId, cleanName, parentId ? getSectionTypeLabel(sectionType) : 'قسم رئيسي', sectionType, JSON.stringify([subPath]), order++);
      createdCount++;
    }
  });

  tx();
  const syncSummary = syncAllAutoSections(db, { logger });
  invalidatePortalDataCaches({ bumpAssets: true });
  logActivity(db, req.adminUser.username, 'اكتشاف الأقسام تلقائياً', `تم إنشاء ${createdCount} قسم من ${norm}`);
  res.json({ ok: true, createdCount, syncSummary, cacheVersion: queryCacheVersion });
});

app.delete('/api/admin/sections/:id', requireAdminAuth, requirePermission('sections'), (req, res) => {
  const id = Number.parseInt(req.params.id, 10);
  const sec = db.prepare('SELECT * FROM sections WHERE id = ?').get(id);
  if (!sec) return res.status(404).json({ error: 'القسم غير موجود.' });
  if (sec.poster_path) deletePosterFile(sec.poster_path);
  const delTx = db.transaction(() => {
    db.prepare('DELETE FROM sections WHERE id = ?').run(id);
    logActivity(db, req.adminUser.username, 'حذف قسم', sec.name, 'warn');
  });
  delTx();
  invalidatePortalDataCaches({ bumpAssets: Boolean(sec.poster_path) });
  res.json({ ok: true, cacheVersion: queryCacheVersion });
});

// ============================================================================
// 13. Admin Items Manager (Manual Additions, Metadata Edits, Featured/Exclusives)
// ============================================================================
app.get('/api/admin/items', requireAdminAuth, (req, res) => {
  const sectionId = req.query.sectionId ? Number.parseInt(req.query.sectionId, 10) : null;
  const q = String(req.query.q || '').trim();
  const type = String(req.query.type || 'all');
  const source = String(req.query.source || 'all');
  const onlyFeatured = req.query.featured === '1';
  const onlyExclusive = req.query.exclusive === '1';

  const where = ['1 = 1'];
  const params = {};
  if (sectionId) { where.push('i.section_id = @sid'); params.sid = sectionId; }
  if (q) { where.push('(i.title LIKE @q OR i.custom_title LIKE @q OR i.subtitle LIKE @q OR i.full_path LIKE @q)'); params.q = `%${q}%`; }
  if (type !== 'all') { where.push('i.item_type = @type'); params.type = type; }
  if (source !== 'all') { where.push('i.source_type = @source'); params.source = source; }
  if (onlyFeatured) where.push('i.is_featured = 1');
  if (onlyExclusive) where.push('i.is_exclusive = 1');

  const totalRow = db.prepare(`
    SELECT COUNT(*) AS cnt
    FROM library_items i
    INNER JOIN sections s ON s.id = i.section_id
    WHERE ${where.join(' AND ')}
  `).get(params);
  const totalCount = Number(totalRow?.cnt || 0);
  const hasPaging = req.query.limit !== undefined || req.query.page !== undefined;
  const limit = hasPaging
    ? Math.min(250, Math.max(1, Number.parseInt(String(req.query.limit || '40'), 10) || 40))
    : 250;
  const page = hasPaging
    ? Math.max(1, Number.parseInt(String(req.query.page || '1'), 10) || 1)
    : 1;
  const offset = (page - 1) * limit;

  const rows = db.prepare(`
    SELECT i.*, s.name AS section_name
    FROM library_items i
    INNER JOIN sections s ON s.id = i.section_id
    WHERE ${where.join(' AND ')}
    ORDER BY i.id DESC
    LIMIT @limit OFFSET @offset
  `).all({ ...params, limit, offset });

  const secCache = new Map();
  const getSec = (sid) => {
    if (!secCache.has(sid)) secCache.set(sid, db.prepare('SELECT * FROM sections WHERE id = ?').get(sid));
    return secCache.get(sid);
  };

  const serialized = rows.map((r) => ({
    ...serializeItemCard(r, getSec(r.section_id), null),
    sectionName: r.section_name
  }));

  res.json({
    items: serialized,
    pagination: {
      page,
      limit,
      offset,
      total: totalCount,
      totalPages: Math.max(1, Math.ceil(totalCount / limit)),
      hasMore: offset + serialized.length < totalCount,
      returned: serialized.length
    }
  });
});

app.post('/api/admin/items', requireAdminAuth, (req, res) => {
  const sectionId = Number.parseInt(req.body?.sectionId, 10);
  const sec = db.prepare('SELECT * FROM sections WHERE id = ?').get(sectionId);
  if (!sec) return res.status(404).json({ error: 'القسم غير موجود.' });
  if (!canUserPublishInSection(req.adminUser, sec)) {
    return res.status(403).json({ error: 'ليس لديك صلاحية النشر في هذا القسم.' });
  }
  if (sec.content_mode === 'auto') {
    return res.status(400).json({ error: 'هذا القسم مضبوط على «تلقائي فقط». غيّر وضع الإضافة إلى «يدوي» أو «كلاهما معاً» لإضافة عناصر يدوياً.' });
  }

  const parentItemId = req.body?.parentItemId ? Number.parseInt(req.body.parentItemId, 10) : null;
  const allowedItemTypes = ['folder', 'movie', 'video', 'audio', 'image', 'download', 'file', 'article', 'link'];
  const rawType = String(req.body?.itemType || req.body?.type || 'video').trim().toLowerCase();
  const itemType = allowedItemTypes.includes(rawType) ? (rawType === 'file' ? 'download' : rawType) : 'video';
  const title = String(req.body?.title || '').trim();
  if (!title) return res.status(400).json({ error: 'عنوان العنصر مطلوب.' });

  const subtitle = String(req.body?.subtitle || '').trim();
  const description = String(req.body?.description || '').trim();
  const articleBody = String(req.body?.articleBody || '').trim();

  let externalUrl = '';
  if (req.body?.externalUrl && String(req.body.externalUrl).trim()) {
    try { externalUrl = validateSafeExternalUrl(req.body.externalUrl); }
    catch (err) { return res.status(400).json({ error: err.message }); }
  }
  if (itemType === 'link' && !externalUrl) {
    return res.status(400).json({ error: 'يرجى إدخال رابط صالح يبدأ بـ http:// أو https://' });
  }

  const canPin = isRootAdminRole(req.adminUser.role) || hasPermission(req.adminUser, 'pin');
  const isFeatured = canPin && req.body?.isFeatured ? 1 : 0;
  const featuredOrder = canPin ? Math.max(0, Number.parseInt(req.body?.featuredOrder || '0', 10) || 0) : 0;
  const isExclusive = canPin && req.body?.isExclusive ? 1 : 0;

  let fullPath = '';
  let fileSize = 0;
  let mimeType = '';
  let extension = '';

  if (req.body?.fileDataUrl) {
    try {
      const uploaded = saveUploadedItemFile(req.body.fileDataUrl, req.body?.fileName || title);
      fullPath = uploaded.fullPath;
      fileSize = uploaded.fileSize;
      mimeType = uploaded.mimeType;
      extension = uploaded.extension;
    } catch (err) {
      return res.status(400).json({ error: err.message });
    }
  } else {
    const rawDiskPath = String(req.body?.fullPath || '').trim();
    fullPath = rawDiskPath ? normalizeDiskPath(rawDiskPath) : '';
    if (fullPath) {
      const protectedDirs = getProtectedServerDirs();
      const realFullPath = resolveRealPathSafe(fullPath);
      const checkReal = realFullPath ? normalizeDiskPath(realFullPath) : fullPath;
      if (
        isBlockedSystemPath(fullPath) ||
        !isWithinAllowedEnvRoots(fullPath) ||
        isSensitiveServerFile(fullPath, protectedDirs) ||
        (activeDbPath && path.resolve(fullPath) === path.resolve(activeDbPath)) ||
        isBlockedSystemPath(checkReal) ||
        !isWithinAllowedEnvRoots(checkReal) ||
        isSensitiveServerFile(checkReal, protectedDirs)
      ) {
        return res.status(403).json({ error: 'المسار على القرص محظور أو يشير إلى ملف حساس.' });
      }
      const secScanPaths = parseScanPaths(sec.scan_paths_json);
      if (secScanPaths.length > 0) {
        const insideConfiguredRoot = secScanPaths.some((root) => {
          const realRoot = resolveRealPathSafe(root) || root;
          return isPathInsideRoot(fullPath, root) && isPathInsideRoot(checkReal, realRoot);
        });
        if (!insideConfiguredRoot) {
          return res.status(403).json({ error: 'المسار يقع خارج المجلدات المصرح بها لهذا القسم.' });
        }
      }
      if (itemType !== 'folder' && !fs.existsSync(fullPath)) {
        return res.status(400).json({ error: 'الملف غير موجود على قرص السيرفر بهذا المسار.' });
      }
      if (fs.existsSync(fullPath)) {
        const st = fs.statSync(fullPath);
        if (st.isFile()) {
          fileSize = st.size;
          extension = path.extname(fullPath).toLowerCase();
          mimeType = getMimeType(fullPath);
        }
      }
    }
  }

  let customPoster = '';
  if (req.body?.posterFileName) {
    try { customPoster = resolveUploadedPosterFileName(req.body.posterFileName); }
    catch (err) { return res.status(400).json({ error: err.message }); }
  } else if (req.body?.posterDataUrl) {
    try { customPoster = saveBase64Poster(req.body.posterDataUrl, 'item'); }
    catch (err) { return res.status(400).json({ error: err.message }); }
  }

  const category = String(req.body?.category || '').trim().slice(0, 60);
  const rawYear = req.body?.releaseYear !== undefined && req.body?.releaseYear !== null && String(req.body.releaseYear).trim() !== ''
    ? Number.parseInt(req.body.releaseYear, 10)
    : null;
  const releaseYear = Number.isInteger(rawYear) && rawYear >= 1920 && rawYear <= 2040 ? rawYear : null;

  const itemStreamSpeedKbps = clampSpeedKbps(req.body?.streamSpeedKbps ?? req.body?.viewSpeedKbps);
  const itemDownloadSpeedKbps = clampSpeedKbps(req.body?.downloadSpeedKbps);

  const altTitlesRaw = req.body?.altTitles !== undefined ? req.body.altTitles : req.body?.aliases;
  const altTitlesStr = Array.isArray(altTitlesRaw)
    ? altTitlesRaw.map((s) => String(s || '').trim()).filter(Boolean).join(', ').slice(0, 500)
    : String(altTitlesRaw || '').trim().slice(0, 500);

  const nowMs = Date.now();
  const pathNorm = fullPath ? normalizePathNorm(fullPath) : '';
  let created = null;
  const insertItemTx = db.transaction(() => {
    const inserted = db.prepare(`
      INSERT INTO library_items (
        section_id, parent_item_id, source_type, item_type, title, custom_title, alt_titles, subtitle,
        description, article_body, full_path, path_norm, external_url, raw_name, custom_poster_path,
        file_size, mime_type, extension, category, release_year,
        is_featured, featured_order, is_exclusive,
        stream_speed_kbps, download_speed_kbps,
        created_by_user_id, disk_mtime_ms, latest_activity_ms
      ) VALUES (?, ?, 'manual', ?, ?, '', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      sectionId, parentItemId, itemType, title, altTitlesStr, subtitle,
      description, articleBody, fullPath, pathNorm, externalUrl, path.basename(fullPath || title), customPoster,
      fileSize, mimeType, extension, category, releaseYear,
      isFeatured, featuredOrder, isExclusive,
      itemStreamSpeedKbps, itemDownloadSpeedKbps,
      req.adminUser.id, nowMs, nowMs
    );

    if (parentItemId) {
      db.prepare("UPDATE library_items SET child_count = child_count + 1, latest_activity_ms = ?, updated_at = datetime('now') WHERE id = ?")
        .run(nowMs, parentItemId);
      // Propagate latest_activity_ms & updated_at up ancestor chain (e.g. Episode -> Season -> Series)
      let ancCursor = db.prepare('SELECT parent_item_id FROM library_items WHERE id = ?').get(parentItemId)?.parent_item_id || null;
      const seenAnc = new Set([parentItemId]);
      while (ancCursor && !seenAnc.has(Number(ancCursor))) {
        const aid = Number(ancCursor);
        seenAnc.add(aid);
        db.prepare("UPDATE library_items SET latest_activity_ms = MAX(latest_activity_ms, ?), updated_at = datetime('now') WHERE id = ?")
          .run(nowMs, aid);
        ancCursor = db.prepare('SELECT parent_item_id FROM library_items WHERE id = ?').get(aid)?.parent_item_id || null;
      }
    }

    indexLibraryItemSearch(db, inserted.lastInsertRowid, sec);
    logActivity(db, req.adminUser.username, 'نشر محتوى جديد', `${title} (${sec.name})`);
    created = db.prepare('SELECT * FROM library_items WHERE id = ?').get(inserted.lastInsertRowid);
  });
  insertItemTx();

  invalidatePortalDataCaches({ bumpAssets: Boolean(customPoster) });

  if (created && !created.is_hidden && !sec.is_hidden) {
    notificationsService.notifyNewContentPublished({
      title: created.title,
      sectionName: sec.name,
      sectionId: sec.id,
      itemId: created.id,
      itemType: created.item_type,
      createdBy: req.adminUser.displayName || req.adminUser.username,
      isAutoScan: false,
      count: 1
    });
  }
  res.status(201).json({ ok: true, item: serializeItemCard(created, sec, null), cacheVersion: queryCacheVersion });
});

app.put('/api/admin/items/:id', requireAdminAuth, (req, res) => {
  const id = Number.parseInt(req.params.id, 10);
  const item = db.prepare('SELECT * FROM library_items WHERE id = ?').get(id);
  if (!item) return res.status(404).json({ error: 'العنصر غير موجود.' });
  const currentSec = db.prepare('SELECT * FROM sections WHERE id = ?').get(item.section_id);
  if (!canUserEditInSection(req.adminUser, currentSec, item)) {
    return res.status(403).json({ error: 'ليس لديك صلاحية تعديل هذا العنصر.' });
  }

  let targetSectionId = item.section_id;
  if (req.body?.sectionId !== undefined && Number(req.body.sectionId) !== Number(item.section_id)) {
    const nextSid = Number.parseInt(req.body.sectionId, 10);
    const nextSec = db.prepare('SELECT * FROM sections WHERE id = ?').get(nextSid);
    if (!nextSec) return res.status(404).json({ error: 'القسم المستهدف غير موجود.' });
    if (!canUserPublishInSection(req.adminUser, nextSec)) {
      return res.status(403).json({ error: 'ليس لديك صلاحية نقل العنصر إلى هذا القسم.' });
    }
    targetSectionId = nextSid;
  }

  const customTitle = req.body?.customTitle !== undefined ? String(req.body.customTitle).trim() : item.custom_title;
  const subtitle = req.body?.subtitle !== undefined ? String(req.body.subtitle).trim() : item.subtitle;
  const description = req.body?.description !== undefined ? String(req.body.description).trim() : item.description;
  const articleBody = req.body?.articleBody !== undefined ? String(req.body.articleBody).trim() : item.article_body;

  let externalUrl = item.external_url || '';
  if (req.body?.externalUrl !== undefined) {
    const rawExt = String(req.body.externalUrl || '').trim();
    if (!rawExt) {
      if (item.item_type === 'link') return res.status(400).json({ error: 'الرابط مطلوب لعناصر الروابط.' });
      externalUrl = '';
    } else {
      try { externalUrl = validateSafeExternalUrl(rawExt); }
      catch (err) { return res.status(400).json({ error: err.message }); }
    }
  }

  const canPin = isRootAdminRole(req.adminUser.role) || hasPermission(req.adminUser, 'pin');
  const isFeatured = req.body?.isFeatured !== undefined
    ? (canPin ? (req.body.isFeatured ? 1 : 0) : item.is_featured)
    : item.is_featured;
  const featuredOrder = req.body?.featuredOrder !== undefined
    ? (canPin ? Math.max(0, Number.parseInt(req.body.featuredOrder || '0', 10) || 0) : item.featured_order)
    : Number(item.featured_order || 0);
  const isExclusive = req.body?.isExclusive !== undefined
    ? (canPin ? (req.body.isExclusive ? 1 : 0) : item.is_exclusive)
    : item.is_exclusive;
  const isHidden = req.body?.isHidden !== undefined ? (req.body.isHidden ? 1 : 0) : item.is_hidden;

  let poster = item.custom_poster_path || '';
  let posterChanged = false;
  if (req.body?.clearPoster && poster) { deletePosterFile(poster); poster = ''; posterChanged = true; }
  if (req.body?.posterFileName) {
    try {
      const saved = resolveUploadedPosterFileName(req.body.posterFileName);
      if (poster && poster !== saved) deletePosterFile(poster);
      poster = saved;
      posterChanged = true;
    } catch (err) { return res.status(400).json({ error: err.message }); }
  } else if (req.body?.posterDataUrl) {
    try {
      const saved = saveBase64Poster(req.body.posterDataUrl, `item${id}`);
      if (poster && poster !== saved) deletePosterFile(poster);
      poster = saved;
      posterChanged = true;
    } catch (err) { return res.status(400).json({ error: err.message }); }
  }

  let fullPath = item.full_path || '';
  let fileSize = item.file_size || 0;
  let mimeType = item.mime_type || '';
  let extension = item.extension || '';
  if (req.body?.fileDataUrl) {
    try {
      const uploaded = saveUploadedItemFile(req.body.fileDataUrl, req.body?.fileName || customTitle || item.title);
      if (fullPath) deleteManagedUploadedFile(fullPath);
      fullPath = uploaded.fullPath;
      fileSize = uploaded.fileSize;
      mimeType = uploaded.mimeType;
      extension = uploaded.extension;
    } catch (err) { return res.status(400).json({ error: err.message }); }
  }

  let selectedVideoPath = item.selected_video_path || '';
  let selectedSubtitlePath = item.selected_subtitle_path || '';
  let selectedPosterPath = item.selected_poster_path || '';
  let diskPosterPath = item.disk_poster_path || '';
  let mediaAssetsJson = item.media_assets_json || '{}';

  if (item.item_type === 'movie') {
    const assets = parseMovieAssetsJson(item.media_assets_json);
    let assetsChanged = false;

    if (req.body?.selectedVideoPath !== undefined) {
      const targetKey = canonicalPathKey(req.body.selectedVideoPath);
      const found = assets.videos.find((v) => canonicalPathKey(v.path) === targetKey);
      if (found) {
        selectedVideoPath = found.path;
        fileSize = Number(found.size || 0);
        mimeType = found.mimeType || getMimeType(found.path);
        extension = found.ext || path.extname(found.path).toLowerCase();
        assetsChanged = true;
      }
    }

    if (req.body?.selectedSubtitlePath !== undefined) {
      const rawSub = String(req.body.selectedSubtitlePath || '').trim();
      if (!rawSub) {
        selectedSubtitlePath = '';
        assetsChanged = true;
      } else {
        const targetKey = canonicalPathKey(rawSub);
        const found = assets.subtitles.find((s) => canonicalPathKey(s.path) === targetKey);
        if (found) {
          selectedSubtitlePath = found.path;
          assetsChanged = true;
        }
      }
    }

    if (req.body?.selectedPosterPath !== undefined) {
      const rawImg = String(req.body.selectedPosterPath || '').trim();
      if (!rawImg) {
        selectedPosterPath = '';
        assetsChanged = true;
      } else {
        const targetKey = canonicalPathKey(rawImg);
        const found = assets.images.find((img) => canonicalPathKey(img.path) === targetKey);
        if (found) {
          selectedPosterPath = found.path;
          diskPosterPath = found.path;
          assetsChanged = true;
          posterChanged = true;
        }
      }
    }

    if (assetsChanged) {
      mediaAssetsJson = JSON.stringify({
        videos: assets.videos.map((v) => ({ ...v, isDefault: canonicalPathKey(v.path) === canonicalPathKey(selectedVideoPath) })),
        subtitles: assets.subtitles.map((s) => ({ ...s, isDefault: canonicalPathKey(s.path) === canonicalPathKey(selectedSubtitlePath) })),
        images: assets.images.map((img) => ({ ...img, isDefault: canonicalPathKey(img.path) === canonicalPathKey(selectedPosterPath) }))
      });
    }
  }

  const nextCategory = req.body?.category !== undefined ? String(req.body.category || '').trim().slice(0, 60) : (item.category || '');
  let nextReleaseYear = item.release_year !== undefined ? item.release_year : null;
  if (req.body?.releaseYear !== undefined) {
    const rawY = String(req.body.releaseYear ?? '').trim();
    if (!rawY) {
      nextReleaseYear = null;
    } else {
      const parsedY = Number.parseInt(rawY, 10);
      nextReleaseYear = Number.isInteger(parsedY) && parsedY >= 1920 && parsedY <= 2040 ? parsedY : nextReleaseYear;
    }
  }

  const rawItemStream = req.body?.streamSpeedKbps !== undefined ? req.body.streamSpeedKbps : req.body?.viewSpeedKbps;
  const nextItemStreamSpeed = rawItemStream !== undefined ? clampSpeedKbps(rawItemStream) : clampSpeedKbps(item.stream_speed_kbps);
  const nextItemDownloadSpeed = req.body?.downloadSpeedKbps !== undefined
    ? clampSpeedKbps(req.body.downloadSpeedKbps)
    : clampSpeedKbps(item.download_speed_kbps);

  const rawAltIn = req.body?.altTitles !== undefined ? req.body.altTitles : req.body?.aliases;
  const nextAltTitles = rawAltIn !== undefined
    ? (Array.isArray(rawAltIn)
      ? rawAltIn.map((s) => String(s || '').trim()).filter(Boolean).join(', ').slice(0, 500)
      : String(rawAltIn || '').trim().slice(0, 500))
    : String(item.alt_titles || '');

  let sec = null;
  let updated = null;
  const nextPathNorm = fullPath ? normalizePathNorm(fullPath) : '';
  const updateItemTx = db.transaction(() => {
    db.prepare(`
      UPDATE library_items SET
        section_id = ?, custom_title = ?, alt_titles = ?, subtitle = ?, description = ?, article_body = ?,
        full_path = ?, path_norm = ?, external_url = ?, custom_poster_path = ?, disk_poster_path = ?, media_assets_json = ?,
        selected_video_path = ?, selected_subtitle_path = ?, selected_poster_path = ?,
        file_size = ?, mime_type = ?, extension = ?, category = ?, release_year = ?,
        is_featured = ?, featured_order = ?, is_exclusive = ?, is_hidden = ?,
        stream_speed_kbps = ?, download_speed_kbps = ?, updated_at = datetime('now')
      WHERE id = ?
    `).run(
      targetSectionId, customTitle, nextAltTitles, subtitle, description, articleBody,
      fullPath, nextPathNorm, externalUrl, poster, diskPosterPath, mediaAssetsJson,
      selectedVideoPath, selectedSubtitlePath, selectedPosterPath,
      fileSize, mimeType, extension, nextCategory, nextReleaseYear,
      isFeatured, featuredOrder, isExclusive, isHidden,
      nextItemStreamSpeed, nextItemDownloadSpeed, id
    );
    sec = db.prepare('SELECT * FROM sections WHERE id = ?').get(targetSectionId);
    indexLibraryItemSearch(db, id, sec);
    logActivity(db, req.adminUser.username, 'تعديل محتوى', customTitle || item.title);
    updated = db.prepare('SELECT * FROM library_items WHERE id = ?').get(id);
  });
  updateItemTx();

  invalidatePortalDataCaches({ bumpAssets: posterChanged });
  res.json({ ok: true, item: serializeItemCard(updated, sec, null), cacheVersion: queryCacheVersion });
});

app.delete('/api/admin/items/:id', requireAdminAuth, (req, res) => {
  const id = Number.parseInt(req.params.id, 10);
  const item = db.prepare('SELECT * FROM library_items WHERE id = ?').get(id);
  if (!item) return res.status(404).json({ error: 'العنصر غير موجود.' });
  const sec = db.prepare('SELECT * FROM sections WHERE id = ?').get(item.section_id);
  const isOwnerContributor = hasPermission(req.adminUser, 'publish') && Number(item.created_by_user_id || 0) === Number(req.adminUser.id || -1);
  const canDelete = isRootAdminRole(req.adminUser.role)
    || ((hasPermission(req.adminUser, 'delete') || isOwnerContributor) && canUserEditInSection(req.adminUser, sec, item));
  if (!canDelete) {
    return res.status(403).json({ error: 'ليس لديك صلاحية حذف هذا العنصر.' });
  }
  if (item.custom_poster_path) deletePosterFile(item.custom_poster_path);
  if (item.full_path) deleteManagedUploadedFile(item.full_path);
  const delItemTx = db.transaction(() => {
    db.prepare('DELETE FROM library_items WHERE id = ?').run(id);
    logActivity(db, req.adminUser.username, 'حذف عنصر من الفهرس', item.title, 'warn');
  });
  delItemTx();
  invalidatePortalDataCaches({ bumpAssets: Boolean(item.custom_poster_path) });
  res.json({ ok: true, cacheVersion: queryCacheVersion });
});

// ============================================================================
// 14. Admin Live TV, News, Users, Requests, Reports, Messages APIs
// ============================================================================
app.get('/api/admin/live', requireAdminAuth, (_req, res) => {
  const rows = db.prepare('SELECT * FROM live_channels ORDER BY id DESC').all();
  res.json({
    channels: rows.map((c) => ({
      id: c.id, name: c.name, category: c.category, streamUrl: c.stream_url,
      posterUrl: c.poster_path ? `/uploads/posters/${encodeURIComponent(path.basename(c.poster_path))}` : '',
      description: c.description, isActive: Boolean(c.is_active), views: Number(c.views || 0)
    }))
  });
});

app.post('/api/admin/live', requireAdminAuth, requirePermission('live'), (req, res) => {
  const name = String(req.body?.name || '').trim();
  const streamUrl = String(req.body?.streamUrl || '').trim();
  if (!name || !streamUrl) return res.status(400).json({ error: 'اسم القناة ورابط البث مطلوبان.' });
  if (!/^(https?|rtsp|rtmp):\/\//i.test(streamUrl)) return res.status(400).json({ error: 'صيغة رابط البث غير صالحة.' });

  let poster = '';
  if (req.body?.posterDataUrl) {
    try { poster = saveBase64Poster(req.body.posterDataUrl, 'live'); }
    catch (err) { return res.status(400).json({ error: err.message }); }
  }
  db.prepare('INSERT INTO live_channels (name, category, stream_url, poster_path, description, is_active) VALUES (?, ?, ?, ?, ?, 1)')
    .run(name, String(req.body?.category || 'بث مباشر'), streamUrl, poster, String(req.body?.description || ''));
  logActivity(db, req.adminUser.username, 'إضافة قناة بث مباشر', name);
  res.status(201).json({ ok: true });
});

app.delete('/api/admin/live/:id', requireAdminAuth, requirePermission('live'), (req, res) => {
  const id = Number.parseInt(req.params.id, 10);
  const existing = db.prepare('SELECT * FROM live_channels WHERE id = ?').get(id);
  if (!existing) return res.status(404).json({ error: 'القناة غير موجودة.' });
  if (existing.poster_path) deletePosterFile(existing.poster_path);
  db.prepare('DELETE FROM live_channels WHERE id = ?').run(id);
  res.json({ ok: true });
});

// News
app.get('/api/admin/news', requireAdminAuth, (_req, res) => {
  res.json({ news: db.prepare('SELECT * FROM news_items ORDER BY id DESC').all() });
});

app.post('/api/admin/news', requireAdminAuth, requirePermission('news'), (req, res) => {
  const title = String(req.body?.title || '').trim();
  if (!title) return res.status(400).json({ error: 'عنوان الخبر مطلوب.' });
  db.prepare('INSERT INTO news_items (title, body, level, is_active) VALUES (?, ?, ?, 1)')
    .run(title, String(req.body?.body || ''), String(req.body?.level || 'info'));
  logActivity(db, req.adminUser.username, 'إضافة خبر', title);
  res.status(201).json({ ok: true });
});

app.delete('/api/admin/news/:id', requireAdminAuth, requirePermission('news'), (req, res) => {
  db.prepare('DELETE FROM news_items WHERE id = ?').run(Number.parseInt(req.params.id, 10));
  res.json({ ok: true });
});

// Admin Users, Permissions, Sessions & Auth Audit Log Management
app.get('/api/admin/users', requireAdminAuth, requirePermission('users'), (_req, res) => {
  const now = Date.now();
  const sessCounts = new Map();
  for (const r of db.prepare('SELECT user_id, COUNT(*) AS cnt FROM admin_sessions WHERE expires_at_ms > ? GROUP BY user_id').all(now)) {
    sessCounts.set(Number(r.user_id), Number(r.cnt || 0));
  }

  const users = db.prepare(`
    SELECT
      id, username, display_name, avatar_path, role, permissions_json,
      allowed_sections_json, preferences_json, is_active, last_login_at, created_at
    FROM admin_users
    ORDER BY id ASC
  `).all().map((u) => {
    const safe = serializeSafeUserRow(u);
    return {
      ...safe,
      display_name: u.display_name,
      is_active: u.is_active,
      last_login_at: u.last_login_at,
      created_at: u.created_at,
      activeSessionsCount: sessCounts.get(Number(u.id)) || 0
    };
  });

  const sectionsList = db.prepare(`
    SELECT id, parent_id, name, is_hidden, sort_order
    FROM sections
    ORDER BY parent_id IS NOT NULL, sort_order ASC, id ASC
  `).all().map((s) => ({
    id: Number(s.id),
    parentId: s.parent_id ? Number(s.parent_id) : null,
    name: s.name,
    isHidden: Boolean(s.is_hidden)
  }));

  res.json({
    users,
    sectionsList,
    availableRoles: Object.keys(ROLE_PERMISSIONS),
    availablePermissions: ALL_PERMISSION_KEYS,
    rolePermissions: ROLE_PERMISSIONS
  });
});

app.post('/api/admin/users', requireAdminAuth, requirePermission('users'), (req, res) => {
  const username = String(req.body?.username || '').trim().toLowerCase();
  const displayName = String(req.body?.displayName || username).trim().slice(0, 80);
  const role = Object.prototype.hasOwnProperty.call(ROLE_PERMISSIONS, req.body?.role) ? req.body.role : 'user';
  const password = String(req.body?.password || '').trim();
  const isActive = req.body?.isActive !== false ? 1 : 0;
  if (!/^[a-z0-9._-]{3,32}$/.test(username)) return res.status(400).json({ error: 'اسم المستخدم غير صالح (3 إلى 32 حرفاً إنجليزياً أو أرقاماً).' });
  if (password.length < 4) return res.status(400).json({ error: 'كلمة المرور يجب أن تكون 4 أحرف على الأقل.' });

  const exists = db.prepare('SELECT id FROM admin_users WHERE LOWER(username) = ?').get(username);
  if (exists) return res.status(409).json({ error: 'اسم المستخدم موجود بالفعل.' });

  let permissions;
  if (role === 'user') {
    permissions = [];
  } else if (Array.isArray(req.body?.permissions) && req.body.permissions.length > 0) {
    permissions = req.body.permissions.map((p) => String(p)).filter((p) => ALL_PERMISSION_KEYS.includes(p));
  } else {
    permissions = ROLE_PERMISSIONS[role];
  }

  const allowedSectionIds = role === 'admin'
    ? []
    : parseAllowedSectionIds(req.body?.allowedSectionIds || []);

  let avatarPath = '';
  if (req.body?.avatarDataUrl) {
    try {
      avatarPath = saveBase64Avatar(req.body.avatarDataUrl, username);
    } catch (err) {
      return res.status(400).json({ error: err.message });
    }
  }

  const { salt, hash } = hashPassword(password);
  const inserted = db.prepare(`
    INSERT INTO admin_users (
      username, display_name, avatar_path, role, permissions_json,
      allowed_sections_json, password_salt, password_hash, is_active
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    username,
    displayName,
    avatarPath,
    role,
    JSON.stringify(permissions),
    JSON.stringify(allowedSectionIds),
    salt,
    hash,
    isActive
  );

  const meta = getRequestSessionMeta(req);
  logAuthEvent(db, {
    userId: Number(inserted.lastInsertRowid),
    username,
    displayName,
    role,
    eventType: 'account_created',
    ipAddress: meta.ipAddress,
    userAgent: meta.userAgent,
    details: `تم إنشاء الحساب بواسطة ${req.adminUser.username} (الدور: ${role})`
  });
  logActivity(db, req.adminUser.username, 'إضافة مستخدم جديد', `${username} (${role})`);

  const createdRow = db.prepare('SELECT * FROM admin_users WHERE id = ?').get(inserted.lastInsertRowid);
  res.status(201).json({ ok: true, id: inserted.lastInsertRowid, user: serializeSafeUserRow(createdRow) });
});

app.put('/api/admin/users/:id', requireAdminAuth, requirePermission('users'), (req, res) => {
  const id = Number.parseInt(req.params.id, 10);
  const existing = db.prepare('SELECT * FROM admin_users WHERE id = ?').get(id);
  if (!existing) return res.status(404).json({ error: 'المستخدم غير موجود.' });

  const displayName = req.body?.displayName !== undefined
    ? (String(req.body.displayName).trim().slice(0, 80) || existing.display_name)
    : existing.display_name;
  const role = Object.prototype.hasOwnProperty.call(ROLE_PERMISSIONS, req.body?.role) ? req.body.role : existing.role;
  const isActive = req.body?.isActive !== undefined ? (req.body.isActive ? 1 : 0) : existing.is_active;

  if (id === req.adminUser.id && !isActive) {
    return res.status(400).json({ error: 'لا يمكنك تعطيل حسابك النشط حالياً.' });
  }

  // Prevent disabling or demoting the last active admin account
  if (existing.role === 'admin' && (role !== 'admin' || !isActive)) {
    const otherAdmins = db.prepare(
      "SELECT COUNT(*) AS cnt FROM admin_users WHERE role = 'admin' AND is_active = 1 AND id != ?"
    ).get(id);
    if (!otherAdmins || Number(otherAdmins.cnt) === 0) {
      return res.status(400).json({ error: 'لا يمكن تعطيل أو تخفيض صلاحية آخر مدير عام نشط في النظام.' });
    }
  }

  let permissions;
  if (role === 'user') {
    permissions = [];
  } else if (Array.isArray(req.body?.permissions) && req.body.permissions.length > 0) {
    permissions = req.body.permissions.map((p) => String(p)).filter((p) => ALL_PERMISSION_KEYS.includes(p));
  } else {
    permissions = ROLE_PERMISSIONS[role];
  }

  const allowedSectionIds = role === 'admin'
    ? []
    : (req.body?.allowedSectionIds !== undefined
        ? parseAllowedSectionIds(req.body.allowedSectionIds)
        : parseAllowedSectionIds(existing.allowed_sections_json));

  let avatarPath = String(existing.avatar_path || '');
  if (req.body?.clearAvatar) {
    if (avatarPath) deleteAvatarFile(avatarPath);
    avatarPath = '';
  } else if (req.body?.avatarDataUrl) {
    try {
      const saved = saveBase64Avatar(req.body.avatarDataUrl, existing.username);
      if (avatarPath) deleteAvatarFile(avatarPath);
      avatarPath = saved;
    } catch (err) {
      return res.status(400).json({ error: err.message });
    }
  }

  const meta = getRequestSessionMeta(req);
  let salt = existing.password_salt;
  let hash = existing.password_hash;
  let passwordChanged = false;
  if (req.body?.password && String(req.body.password).trim().length > 0) {
    const newPass = String(req.body.password).trim();
    if (newPass.length < 4) return res.status(400).json({ error: 'كلمة المرور يجب أن تكون 4 أحرف على الأقل.' });
    const hashed = hashPassword(newPass);
    salt = hashed.salt;
    hash = hashed.hash;
    passwordChanged = true;
    db.prepare('DELETE FROM admin_sessions WHERE user_id = ?').run(id);
  }

  // Immediately revoke all sessions when disabling account or revoking admin access
  if (!isActive || (existing.role !== 'user' && role === 'user')) {
    db.prepare('DELETE FROM admin_sessions WHERE user_id = ?').run(id);
  }

  db.prepare(`
    UPDATE admin_users
    SET display_name = ?, avatar_path = ?, role = ?, permissions_json = ?, allowed_sections_json = ?,
        password_salt = ?, password_hash = ?, is_active = ?
    WHERE id = ?
  `).run(
    displayName,
    avatarPath,
    role,
    JSON.stringify(permissions),
    JSON.stringify(allowedSectionIds),
    salt,
    hash,
    isActive,
    id
  );

  if (existing.is_active && !isActive) {
    logAuthEvent(db, {
      userId: id,
      username: existing.username,
      displayName,
      role,
      eventType: 'account_disabled',
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
      details: `تم تعطيل الحساب وإنهاء جلساته بواسطة ${req.adminUser.username}`
    });
  } else if (!existing.is_active && isActive) {
    logAuthEvent(db, {
      userId: id,
      username: existing.username,
      displayName,
      role,
      eventType: 'account_enabled',
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
      details: `تم إعادة تفعيل الحساب بواسطة ${req.adminUser.username}`
    });
  }
  if (passwordChanged) {
    logAuthEvent(db, {
      userId: id,
      username: existing.username,
      displayName,
      role,
      eventType: 'password_changed',
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
      details: `تم تعيين كلمة مرور جديدة للحساب بواسطة ${req.adminUser.username}`
    });
  }

  logActivity(db, req.adminUser.username, 'تعديل بيانات وصلاحيات مستخدم', `${existing.username} (${role})`);
  const updatedRow = db.prepare('SELECT * FROM admin_users WHERE id = ?').get(id);
  res.json({ ok: true, user: serializeSafeUserRow(updatedRow) });
});

app.patch('/api/admin/users/:id/status', requireAdminAuth, requirePermission('users'), (req, res) => {
  const id = Number.parseInt(req.params.id, 10);
  const existing = db.prepare('SELECT * FROM admin_users WHERE id = ?').get(id);
  if (!existing) return res.status(404).json({ error: 'المستخدم غير موجود.' });

  const isActive = req.body?.isActive ? 1 : 0;
  if (id === req.adminUser.id && !isActive) {
    return res.status(400).json({ error: 'لا يمكنك تعطيل حسابك النشط حالياً.' });
  }
  if (existing.role === 'admin' && !isActive) {
    const otherAdmins = db.prepare(
      "SELECT COUNT(*) AS cnt FROM admin_users WHERE role = 'admin' AND is_active = 1 AND id != ?"
    ).get(id);
    if (!otherAdmins || Number(otherAdmins.cnt) === 0) {
      return res.status(400).json({ error: 'لا يمكن تعطيل آخر مدير عام نشط في النظام.' });
    }
  }

  db.prepare('UPDATE admin_users SET is_active = ? WHERE id = ?').run(isActive, id);
  if (!isActive) {
    db.prepare('DELETE FROM admin_sessions WHERE user_id = ?').run(id);
  }

  const meta = getRequestSessionMeta(req);
  logAuthEvent(db, {
    userId: id,
    username: existing.username,
    displayName: existing.display_name || existing.username,
    role: existing.role,
    eventType: isActive ? 'account_enabled' : 'account_disabled',
    ipAddress: meta.ipAddress,
    userAgent: meta.userAgent,
    details: isActive
      ? `تم تفعيل الحساب بواسطة ${req.adminUser.username}`
      : `تم تعطيل الحساب وإنهاء جلساته فوراً بواسطة ${req.adminUser.username}`
  });
  logActivity(db, req.adminUser.username, isActive ? 'تفعيل حساب مستخدم' : 'تعطيل حساب مستخدم', existing.username, isActive ? 'info' : 'warn');
  res.json({ ok: true, isActive: Boolean(isActive) });
});

app.delete('/api/admin/users/:id', requireAdminAuth, requirePermission('users'), (req, res) => {
  const id = Number.parseInt(req.params.id, 10);
  if (id === req.adminUser.id) return res.status(400).json({ error: 'لا يمكنك حذف حسابك النشط حالياً.' });
  const target = db.prepare('SELECT id, username, display_name, role, avatar_path FROM admin_users WHERE id = ?').get(id);
  if (!target) return res.status(404).json({ error: 'المستخدم غير موجود.' });
  if (target.role === 'admin') {
    const otherAdmins = db.prepare(
      "SELECT COUNT(*) AS cnt FROM admin_users WHERE role = 'admin' AND is_active = 1 AND id != ?"
    ).get(id);
    if (!otherAdmins || Number(otherAdmins.cnt) === 0) {
      return res.status(400).json({ error: 'لا يمكن حذف آخر مدير عام نشط في النظام.' });
    }
  }
  if (target.avatar_path) deleteAvatarFile(target.avatar_path);
  db.prepare('DELETE FROM admin_sessions WHERE user_id = ?').run(id);
  db.prepare('DELETE FROM admin_users WHERE id = ?').run(id);
  const meta = getRequestSessionMeta(req);
  logAuthEvent(db, {
    userId: null,
    username: target.username,
    displayName: target.display_name || target.username,
    role: target.role,
    eventType: 'account_deleted',
    ipAddress: meta.ipAddress,
    userAgent: meta.userAgent,
    details: `تم حذف الحساب بواسطة ${req.adminUser.username}`
  });
  logActivity(db, req.adminUser.username, 'حذف حساب مستخدم', target.username, 'warn');
  res.json({ ok: true });
});

// Active Sessions Administration
app.get('/api/admin/sessions', requireAdminAuth, requirePermission('users'), (req, res) => {
  const rows = db.prepare(`
    SELECT
      s.session_id, s.token, s.remember, s.ip_address, s.user_agent,
      s.created_at_ms, s.last_active_at_ms, s.expires_at_ms,
      u.id AS user_id, u.username, u.display_name, u.role, u.avatar_path
    FROM admin_sessions s
    INNER JOIN admin_users u ON u.id = s.user_id
    WHERE s.expires_at_ms > ?
    ORDER BY s.last_active_at_ms DESC, s.created_at_ms DESC
  `).all(Date.now());

  res.json({
    sessions: rows.map((r) => ({
      sessionId: r.session_id || '',
      isCurrent: r.token === req.adminToken,
      userId: Number(r.user_id),
      username: r.username,
      displayName: r.display_name || r.username,
      role: r.role,
      avatarUrl: r.avatar_path ? `/uploads/avatars/${encodeURIComponent(r.avatar_path)}` : '',
      remember: Boolean(r.remember),
      ipAddress: r.ip_address || '',
      userAgent: r.user_agent || '',
      createdAt: new Date(Number(r.created_at_ms || 0)).toISOString(),
      lastActiveAt: new Date(Number(r.last_active_at_ms || r.created_at_ms || 0)).toISOString(),
      expiresAt: new Date(Number(r.expires_at_ms || 0)).toISOString()
    }))
  });
});

app.delete('/api/admin/sessions/:sessionId', requireAdminAuth, requirePermission('users'), (req, res) => {
  const sessionId = String(req.params.sessionId || '').trim();
  if (!sessionId) return res.status(400).json({ error: 'معرّف الجلسة غير صالح.' });
  const target = db.prepare(`
    SELECT s.token, s.user_id, u.username, u.display_name, u.role
    FROM admin_sessions s
    LEFT JOIN admin_users u ON u.id = s.user_id
    WHERE s.session_id = ?
  `).get(sessionId);
  if (!target) return res.status(404).json({ error: 'الجلسة غير موجودة.' });

  db.prepare('DELETE FROM admin_sessions WHERE session_id = ?').run(sessionId);
  const wasCurrent = target.token === req.adminToken;
  if (wasCurrent) clearSessionCookie(res);

  const meta = getRequestSessionMeta(req);
  logAuthEvent(db, {
    userId: target.user_id ? Number(target.user_id) : null,
    username: target.username || '',
    displayName: target.display_name || '',
    role: target.role || '',
    eventType: 'session_revoked',
    ipAddress: meta.ipAddress,
    userAgent: meta.userAgent,
    details: `تم إنهاء الجلسة (${sessionId}) بواسطة ${req.adminUser.username}`
  });
  logActivity(db, req.adminUser.username, 'إنهاء جلسة مستخدم', `${target.username || sessionId}`, 'warn');
  res.json({ ok: true, wasCurrent });
});

// Login & Logout Audit Logs Administration
app.get('/api/admin/auth-logs', requireAdminAuth, requirePermission('logs'), (req, res) => {
  if (!hasPermission(req.adminUser, 'users') && !hasPermission(req.adminUser, 'logs')) {
    return res.status(403).json({ error: 'FORBIDDEN', message: 'ليست لديك صلاحية عرض سجل الدخول والخروج.' });
  }
  const limit = Math.min(500, Math.max(10, Number.parseInt(req.query.limit || '150', 10) || 150));
  const username = String(req.query.username || '').trim().toLowerCase();
  const eventType = String(req.query.eventType || '').trim();

  const clauses = [];
  const params = [];
  if (username) {
    clauses.push('LOWER(username) LIKE ?');
    params.push(`%${username}%`);
  }
  if (eventType) {
    clauses.push('event_type = ?');
    params.push(eventType);
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const logs = db.prepare(`SELECT * FROM auth_logs ${where} ORDER BY id DESC LIMIT ?`).all(...params, limit);
  const totalCount = Number(db.prepare(`SELECT COUNT(*) AS cnt FROM auth_logs ${where}`).get(...params)?.cnt || 0);
  res.json({ logs, totalCount });
});

app.delete('/api/admin/auth-logs', requireAdminAuth, requirePermission('logs'), (req, res) => {
  db.prepare('DELETE FROM auth_logs').run();
  logActivity(db, req.adminUser.username, 'مسح سجل الدخول والخروج', 'تم تنظيف سجل الدخول والخروج', 'warn');
  res.json({ ok: true });
});

// Requests, Reports, Messages
app.get('/api/admin/requests', requireAdminAuth, (_req, res) => {
  res.json({ requests: db.prepare('SELECT * FROM subscriber_requests ORDER BY id DESC').all() });
});

app.patch('/api/admin/requests/:id', requireAdminAuth, requirePermission('requests'), (req, res) => {
  const id = Number.parseInt(req.params.id, 10);
  const status = ['pending', 'completed', 'rejected'].includes(req.body?.status) ? req.body.status : 'completed';
  db.prepare('UPDATE subscriber_requests SET status = ?, admin_reply = ? WHERE id = ?')
    .run(status, String(req.body?.adminReply || ''), id);
  res.json({ ok: true });
});

app.delete('/api/admin/requests/:id', requireAdminAuth, requirePermission('requests'), (req, res) => {
  db.prepare('DELETE FROM subscriber_requests WHERE id = ?').run(Number.parseInt(req.params.id, 10));
  res.json({ ok: true });
});

app.get('/api/admin/reports', requireAdminAuth, (_req, res) => {
  res.json({ reports: db.prepare('SELECT * FROM subscriber_reports ORDER BY id DESC').all() });
});

app.patch('/api/admin/reports/:id', requireAdminAuth, requirePermission('requests'), (req, res) => {
  const id = Number.parseInt(req.params.id, 10);
  const status = req.body?.status === 'resolved' ? 'resolved' : 'open';
  db.prepare('UPDATE subscriber_reports SET status = ? WHERE id = ?').run(status, id);
  res.json({ ok: true });
});

app.delete('/api/admin/reports/:id', requireAdminAuth, requirePermission('requests'), (req, res) => {
  db.prepare('DELETE FROM subscriber_reports WHERE id = ?').run(Number.parseInt(req.params.id, 10));
  res.json({ ok: true });
});

app.get('/api/admin/messages', requireAdminAuth, (_req, res) => {
  res.json({ messages: db.prepare('SELECT * FROM subscriber_messages ORDER BY id DESC').all() });
});

app.patch('/api/admin/messages/:id', requireAdminAuth, requirePermission('requests'), (req, res) => {
  const id = Number.parseInt(req.params.id, 10);
  db.prepare('UPDATE subscriber_messages SET is_read = 1, admin_reply = ? WHERE id = ?')
    .run(String(req.body?.adminReply || ''), id);
  res.json({ ok: true });
});

app.delete('/api/admin/messages/:id', requireAdminAuth, requirePermission('requests'), (req, res) => {
  db.prepare('DELETE FROM subscriber_messages WHERE id = ?').run(Number.parseInt(req.params.id, 10));
  res.json({ ok: true });
});

// ============================================================================
// 15. Admin SPA Routes (/admin, /admin/sections, etc.)
// ============================================================================
app.get(['/admin', '/admin/*'], serveAdminSpaPage);
app.use('/api', (_req, res) => res.status(404).json({ ok: false, error: 'نقطة الـ API المطلوبة غير موجودة.' }));
app.use(logger.errorMiddleware());

// ============================================================================
// 16. Periodic Auto-Scan, PID Management & Server Boot
// ============================================================================
function writePidFile(port) {
  try {
    fs.mkdirSync(path.dirname(PID_FILE), { recursive: true });
    fs.writeFileSync(
      PID_FILE,
      JSON.stringify({
        pid: process.pid,
        port,
        host: getConfiguredHost(),
        bindHost: serverRuntime.bindHost,
        startedAt: new Date(serverRuntime.startedAtMs).toISOString()
      }, null, 2) + '\n',
      'utf8'
    );
  } catch (err) {
    logger.warn('تعذر كتابة ملف PID', { error: err.message });
  }
}

function removePidFile() {
  try {
    if (fs.existsSync(PID_FILE)) {
      const raw = JSON.parse(fs.readFileSync(PID_FILE, 'utf8'));
      if (!raw || raw.pid === process.pid) fs.unlinkSync(PID_FILE);
    }
  } catch (_e) { /* ignore */ }
}

function configurePeriodicScan(intervalMinutes) {
  if (serverRuntime.scanTimer) {
    clearInterval(serverRuntime.scanTimer);
    serverRuntime.scanTimer = null;
  }
  if (serverRuntime.scanBackoffTimer) {
    clearTimeout(serverRuntime.scanBackoffTimer);
    serverRuntime.scanBackoffTimer = null;
  }
  const rawMins = Math.max(0, Number.parseInt(intervalMinutes || '0', 10) || 0);
  const mins = rawMins > 0 ? Math.max(5, rawMins) : 0;
  if (mins > 0) {
    const runCalmPeriodicScan = (attempt = 0) => {
      if (!db || serverRuntime.restoreInProgress || serverRuntime.syncInProgress || serverRuntime.periodicScanRunning || serverRuntime.postRestoreSyncState?.active || activePosterFetchJobId) {
        return;
      }
      // Yield CPU & disk I/O with polite backoff whenever subscribers are streaming or actively browsing
      if ((serverRuntime.activeStreams > 0 || serverRuntime.activePortalRequests > 0) && attempt < 3) {
        const delayMs = 30000 * (attempt + 1);
        serverRuntime.scanBackoffTimer = setTimeout(() => {
          serverRuntime.scanBackoffTimer = null;
          runCalmPeriodicScan(attempt + 1);
        }, delayMs);
        if (typeof serverRuntime.scanBackoffTimer.unref === 'function') serverRuntime.scanBackoffTimer.unref();
        return;
      }
      serverRuntime.periodicScanRunning = true;
      Promise.resolve()
        .then(() => syncAllAutoSectionsAsync(db, { logger }))
        .then((summary) => {
          serverRuntime.lastSyncSummary = summary;
          invalidateQueryCache();
          logger.info('اكتمال الفحص الدوري التلقائي', summary);
          logPerformanceSnapshot('periodic_scan_done');
        })
        .catch((err) => {
          logger.error('خطأ أثناء الفحص الدوري التلقائي', err);
          console.error('[AUTO-SCAN ERROR]', err && err.message ? err.message : err);
        })
        .finally(() => {
          serverRuntime.periodicScanRunning = false;
        });
    };
    serverRuntime.scanTimer = setInterval(() => runCalmPeriodicScan(0), mins * 60 * 1000);
    if (typeof serverRuntime.scanTimer.unref === 'function') serverRuntime.scanTimer.unref();
  }
}

function syncLibraryPathsFromSections() {
  if (!db) return;
  const rows = db.prepare('SELECT id, name, section_type, scan_paths_json, auto_scan_enabled FROM sections').all();
  const existingSet = new Set(
    db.prepare('SELECT disk_path, section_id FROM library_paths').all()
      .map((r) => `${String(r.disk_path || '')}|${Number(r.section_id || 0)}`)
  );
  const toInsert = [];
  for (const row of rows) {
    for (const rawPath of parseScanPaths(row.scan_paths_json)) {
      const norm = normalizeDiskPath(rawPath);
      if (!norm || isBlockedSystemPath(norm)) continue;
      const key = `${norm}|${Number(row.id || 0)}`;
      if (existingSet.has(key)) continue;
      existingSet.add(key);
      toInsert.push([row.name, norm, row.id, row.section_type || 'mixed', row.auto_scan_enabled ? 1 : 0]);
    }
  }
  if (toInsert.length === 0) return;
  const ins = db.prepare(`
    INSERT OR IGNORE INTO library_paths (label, disk_path, section_id, media_type, is_enabled, auto_scan)
    VALUES (?, ?, ?, ?, 1, ?)
  `);
  const tx = db.transaction(() => {
    for (const params of toInsert) {
      ins.run(...params);
    }
  });
  tx();
}

function scheduleDeferredStartupSync(delayMs = 1500) {
  if (serverRuntime.startupSyncTimer) {
    clearTimeout(serverRuntime.startupSyncTimer);
    serverRuntime.startupSyncTimer = null;
  }
  serverRuntime.startupSyncStatus = 'queued';
  const safeDelay = Math.max(250, Math.min(10000, Number(delayMs) || 1500));
  serverRuntime.startupSyncTimer = setTimeout(() => {
    serverRuntime.startupSyncTimer = null;
    if (!db || serverRuntime.isClosing || serverRuntime.restoreInProgress) {
      serverRuntime.startupSyncStatus = 'skipped';
      return;
    }
    if (serverRuntime.syncInProgress || serverRuntime.periodicScanRunning || serverRuntime.startupSyncRunning) {
      serverRuntime.startupSyncStatus = 'skipped';
      return;
    }
    serverRuntime.startupSyncRunning = true;
    serverRuntime.startupSyncStatus = 'running';
    Promise.resolve()
      .then(async () => {
        if (!db || serverRuntime.isClosing || serverRuntime.restoreInProgress) {
          serverRuntime.startupSyncStatus = 'skipped';
          return;
        }
        try {
          const summary = await syncAllAutoSectionsAsync(db, { logger });
          if (!db || serverRuntime.isClosing) return;
          serverRuntime.lastSyncSummary = summary;
        } catch (scanErr) {
          logger.error('تعذر إكمال الفحص الأولي للأقسام بعد الإقلاع', scanErr);
          serverRuntime.lastSyncSummary = {
            sectionsSynced: 0,
            foldersIndexed: 0,
            filesIndexed: 0,
            errors: [String(scanErr && scanErr.message ? scanErr.message : scanErr)]
          };
        }
        if (!db || serverRuntime.isClosing || serverRuntime.restoreInProgress) return;
        try {
          rebuildAllSearchIndexes(db, true);
        } catch (idxErr) {
          logger.error('تعذر تحديث فهرس البحث بعد الإقلاع', idxErr);
        }
        invalidateSearchCache();
        invalidateQueryCache();
        serverRuntime.startupSyncStatus = 'completed';
        logPerformanceSnapshot('startup_sync_done');
      })
      .catch((err) => {
        serverRuntime.startupSyncStatus = 'error';
        logger.warn('تعذر إكمال مهمة الفحص المؤجل بعد الإقلاع', { error: err?.message || String(err) });
      })
      .finally(() => {
        serverRuntime.startupSyncRunning = false;
      });
  }, safeDelay);
  if (typeof serverRuntime.startupSyncTimer.unref === 'function') {
    serverRuntime.startupSyncTimer.unref();
  }
}

async function startServer(options = {}) {
  const bootStartMs = Date.now();
  serverRuntime.isClosing = false;
  if (serverRuntime.startupSyncTimer) {
    clearTimeout(serverRuntime.startupSyncTimer);
    serverRuntime.startupSyncTimer = null;
  }
  serverRuntime.startupSyncRunning = false;
  serverRuntime.startupSyncStatus = 'idle';
  serverRuntime.startupDurationMs = 0;

  // Reset module-level runtime caches & job maps cleanly on each start (important for tests & restarts)
  try { invalidateQueryCache(); } catch (_e) { /* ignore */ }
  try { invalidateSearchCache(); } catch (_e) { /* ignore */ }
  try { clearImageMetaCache(); } catch (_e) { /* ignore */ }
  posterFingerprintCache.clear();
  serverRuntime.browseRelinkCooldown.clear();
  serverRuntime.perf.samples.fill(0);
  serverRuntime.perf.index = 0;
  serverRuntime.perf.count = 0;
  serverRuntime.perf.totalRequests = 0;
  serverRuntime.perf.slowRequests = 0;
  serverRuntime.perf.lastResponseTimeMs = 0;
  posterFetchJobs.clear();
  activePosterFetchJobId = '';
  restoreProgressJobs.clear();
  serverRuntime.restoreInProgress = false;
  serverRuntime.activeRestoreJobId = '';
  serverRuntime.activeRestoreToken = '';

  // Reload centralized config on each start so manual edits to server.config.json always apply
  const freshConfig = loadConfig();
  const bindRes = resolveBindHost(freshConfig.server.bindAddress, freshConfig.server.autoFallbackBind);

  activeDbPath = options.dbPath ? path.resolve(options.dbPath) : DB_PATH;
  activeBackupsDir = options.backupsDir ? path.resolve(options.backupsDir) : BACKUPS_DIR;
  activeUploadsDir = options.uploadsDir ? path.resolve(options.uploadsDir) : UPLOADS_DIR;
  activePostersDir = options.postersDir ? path.resolve(options.postersDir) : (options.uploadsDir ? path.join(activeUploadsDir, 'posters') : POSTERS_DIR);
  activeAnnouncementsDir = options.announcementsDir ? path.resolve(options.announcementsDir) : (options.uploadsDir ? path.join(activeUploadsDir, 'announcements') : ANNOUNCEMENTS_DIR);
  activeBannersDir = options.bannersDir ? path.resolve(options.bannersDir) : (options.uploadsDir ? path.join(activeUploadsDir, 'banners') : BANNERS_DIR);
  activeThemesDir = options.themesDir ? path.resolve(options.themesDir) : (options.uploadsDir ? path.join(path.dirname(activeUploadsDir), 'themes') : THEMES_DIR);
  serverRuntime.skipConfigFileSave = Boolean(options.skipConfigFileSave);
  serverRuntime.extraBackupDirs = Array.isArray(options.extraBackupDirs) ? options.extraBackupDirs : [];
  fs.mkdirSync(path.dirname(activeDbPath), { recursive: true });
  fs.mkdirSync(activeBackupsDir, { recursive: true });
  fs.mkdirSync(activeUploadsDir, { recursive: true });
  fs.mkdirSync(activePostersDir, { recursive: true });
  fs.mkdirSync(activeAnnouncementsDir, { recursive: true });
  fs.mkdirSync(activeBannersDir, { recursive: true });
  fs.mkdirSync(activeThemesDir, { recursive: true });

  db = await createDatabase(activeDbPath, SQL_WASM_PATH);
  ensureDefaultSettings(db);

  // Keep config file values synchronized on startup if not explicitly preserved in DB
  if (!options.preserveDbNetworkSettings) {
    setSetting(db, 'server_host', freshConfig.server.host);
    setSetting(db, 'server_port', String(freshConfig.server.port));
    serverRuntime.configuredHost = freshConfig.server.host;
  } else {
    serverRuntime.configuredHost = sanitizeHost(getSetting(db, 'server_host', freshConfig.server.host), freshConfig.server.host);
  }

  bootstrapInitialData();
  ensurePrimaryMoviesSection();
  syncLibraryPathsFromSections();

  // Do NOT block HTTP listen with full disk scan or full search index rebuild;
  // port 3000 must bind and answer /api/health & /admin within seconds, while disk sync runs asynchronously afterwards.
  const deferStartupScan = options.syncOnStartup !== true;
  if (!deferStartupScan) {
    try {
      serverRuntime.lastSyncSummary = syncAllAutoSections(db, { logger });
    } catch (scanErr) {
      logger.error('تعذر إكمال الفحص الأولي للأقسام عند الإقلاع', scanErr);
      console.error('[STARTUP SCAN WARN]', scanErr && scanErr.message ? scanErr.message : scanErr);
      serverRuntime.lastSyncSummary = { sectionsSynced: 0, foldersIndexed: 0, filesIndexed: 0, errors: [String(scanErr && scanErr.message ? scanErr.message : scanErr)] };
    }
    try {
      rebuildAllSearchIndexes(db, true);
    } catch (idxErr) {
      logger.error('تعذر تحديث فهرس البحث عند الإقلاع', idxErr);
      console.error('[STARTUP INDEX WARN]', idxErr && idxErr.message ? idxErr.message : idxErr);
    }
    invalidateSearchCache();
    serverRuntime.startupSyncStatus = 'completed';
  } else {
    serverRuntime.lastSyncSummary = { sectionsSynced: 0, foldersIndexed: 0, filesIndexed: 0, deferred: true, errors: [] };
    serverRuntime.startupSyncStatus = options.skipStartupScan ? 'skipped' : 'queued';
  }

  const savedMins = Number.parseInt(getSetting(db, 'auto_scan_interval_minutes', '0'), 10) || 0;
  configurePeriodicScan(savedMins);

  const effectivePort = options.port !== undefined
    ? Number(options.port)
    : sanitizePort(process.env.PORT || freshConfig.server.port, PORT);
  let effectiveBind = options.host || bindRes.bindHost;
  serverRuntime.port = effectivePort;
  serverRuntime.bindHost = effectiveBind;
  serverRuntime.startedAtMs = Date.now();
  serverRuntime.posterFetchOptions = {
    customProvider: typeof options.posterFetchProvider === 'function' ? options.posterFetchProvider : null,
    webFallbackProvider: typeof options.posterFetchWebFallback === 'function' ? options.posterFetchWebFallback : null,
    allowLocalhost: Boolean(options.posterFetchAllowLocalhost)
  };

  const tryListen = (bindAddr) => new Promise((resolve, reject) => {
    const srv = app.listen(effectivePort, bindAddr, () => resolve(srv));
    srv.once('error', (err) => {
      try { srv.close(); } catch (_e) { /* ignore */ }
      reject(err);
    });
  });

  let server;
  const allowListenFallback = !options.host && freshConfig.server.autoFallbackBind !== false;
  const bindCandidates = [effectiveBind];
  if (allowListenFallback) {
    if (!bindCandidates.includes('0.0.0.0')) bindCandidates.push('0.0.0.0');
    if (!bindCandidates.includes('127.0.0.1')) bindCandidates.push('127.0.0.1');
  }

  let lastListenErr = null;
  for (let i = 0; i < bindCandidates.length; i++) {
    const candidateBind = bindCandidates[i];
    try {
      server = await tryListen(candidateBind);
      effectiveBind = candidateBind;
      serverRuntime.bindHost = effectiveBind;
      break;
    } catch (err) {
      lastListenErr = err;
      const canRetryNext = (err && (err.code === 'EADDRNOTAVAIL' || (err.code === 'EACCES' && candidateBind !== '127.0.0.1'))) && i < bindCandidates.length - 1;
      if (canRetryNext) {
        console.error(`[LISTEN WARN] Failed to bind ${candidateBind}:${effectivePort} (${err.code}); retrying ${bindCandidates[i + 1]}:${effectivePort}...`);
        continue;
      }
      console.error(`[LISTEN ERROR] code=${err && err.code ? err.code : 'UNKNOWN'} bind=${candidateBind} port=${effectivePort} message=${err && err.message ? err.message : err}`);
      throw err;
    }
  }
  if (!server && lastListenErr) {
    throw lastListenErr;
  }

  // Optimize HTTP server for multi-device LAN streaming & concurrent connections
  server.keepAliveTimeout = freshConfig.server.keepAliveTimeoutMs || 65000;
  server.headersTimeout = server.keepAliveTimeout + 2000;
  server.requestTimeout = 0; // Allow long HD video streaming without premature socket timeout
  server.maxConnections = freshConfig.server.maxConnections || 200;

  server.on('connection', (socket) => {
    serverRuntime.activeConnections += 1;
    if (serverRuntime.activeConnections > serverRuntime.peakConnections) {
      serverRuntime.peakConnections = serverRuntime.activeConnections;
    }
    socket.on('error', (err) => {
      if (err && err.code !== 'ECONNRESET' && err.code !== 'EPIPE' && err.code !== 'ECONNABORTED') {
        logger.error('خطأ في اتصال الشبكة (Socket)', { code: err.code || '', message: err.message });
      }
      if (!socket.destroyed) {
        try { socket.destroy(); } catch (_e) {}
      }
    });
    socket.on('close', () => {
      serverRuntime.activeConnections = Math.max(0, serverRuntime.activeConnections - 1);
    });
  });

  server.on('clientError', (_err, socket) => {
    if (socket && !socket.destroyed) {
      try { socket.destroy(); } catch (_e) {}
    }
  });

  // Phase 11: Attach native RFC 6455 WebSocket server on /ws/chat
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => {
      if (!socket.destroyed) {
        try { socket.destroy(); } catch (_e) {}
      }
    });
    chatEngine.handleUpgrade(req, socket, head);
  });

  const actualPort = server.address()?.port || effectivePort;
  serverRuntime.port = actualPort;
  serverRuntime.startupDurationMs = Math.max(1, Date.now() - bootStartMs);

  if (!options.skipPidFile) {
    writePidFile(actualPort);
  }

  logger.info('تم تشغيل سيرفر استراحة الكامل بنجاح', {
    configuredHost: getConfiguredHost(),
    bindHost: effectiveBind,
    port: actualPort,
    startupDurationMs: serverRuntime.startupDurationMs,
    deferredStartupScan: deferStartupScan,
    fellBackFrom: bindRes.fellBack ? bindRes.requested : null,
    maxConnections: server.maxConnections
  });
  logPerformanceSnapshot('startup');

  if (deferStartupScan && !options.skipStartupScan) {
    scheduleDeferredStartupSync(options.startupSyncDelayMs !== undefined ? options.startupSyncDelayMs : 1500);
  }

  if (!options.silent) {
    const configuredHost = getConfiguredHost();
    const configuredUrl = formatServerUrl(configuredHost, actualPort);
    const lanList = getLanAddresses();
    console.log('');
    console.log('====================================================================');
    console.log(`   استراحة الكامل (Alkamel Straha) — الإصدار ${freshConfig.app.version}`);
    console.log('   سيرفر محلي متكامل لنظام Windows 10 (LAN + RTL + Range Streaming)');
    console.log('====================================================================');
    console.log(`  وضع التشغيل       : ${IS_PKG ? 'Standalone Windows EXE (pkg + sql.js)' : 'Node.js Runtime (sql.js)'}`);
    console.log(`  العنوان المعتمد    : ${configuredUrl}`);
    console.log(`  عنوان الاستماع     : ${effectiveBind}:${actualPort}${bindRes.fellBack ? ` (تحويل آمن من ${bindRes.requested})` : ''}`);
    console.log(`  العنوان المحلي     : http://localhost:${actualPort}`);
    if (lanList.length > 0) {
      lanList.forEach((item, idx) => {
        const tag = item.isConfiguredHost
          ? '★ عنوان السيرفر (10.10.10.10)'
          : idx === 0
            ? '★ الشبكة المحلية (المكتشف)  '
            : '  عنوان شبكة إضافي          ';
        console.log(`  ${tag}: ${item.url}   (${item.interface})`);
      });
    }
    console.log(`  صفحة حالة السيرفر  : ${configuredUrl}/status`);
    console.log(`  لوحة الإدارة      : ${configuredUrl}/admin`);
    console.log(`  إدارة الأقسام     : ${configuredUrl}/admin/sections`);
    console.log(`  فحص الحالة (API)  : http://localhost:${actualPort}/api/status`);
    console.log('--------------------------------------------------------------------');
    console.log(`  ملف الإعدادات     : ${APP_CONFIG.configPath}`);
    console.log(`  قاعدة البيانات     : ${activeDbPath}`);
    console.log(`  النسخ الاحتياطي   : ${activeBackupsDir}`);
    console.log(`  مجلد السجلات      : ${LOGS_DIR}`);
    console.log(`  زمن جاهزية المنفذ  : ${serverRuntime.startupDurationMs}ms (الفحص الخلفي: ${deferStartupScan ? 'مؤجل بالخلفية' : 'مكتمل'})`);
    console.log('====================================================================');
    console.log('');
  }

  const closeServer = () => new Promise((resolve) => {
    serverRuntime.isClosing = true;
    if (serverRuntime.startupSyncTimer) {
      clearTimeout(serverRuntime.startupSyncTimer);
      serverRuntime.startupSyncTimer = null;
    }
    if (serverRuntime.scanTimer) {
      clearInterval(serverRuntime.scanTimer);
      serverRuntime.scanTimer = null;
    }
    if (serverRuntime.scanBackoffTimer) {
      clearTimeout(serverRuntime.scanBackoffTimer);
      serverRuntime.scanBackoffTimer = null;
    }
    if (activePosterFetchJobId) {
      const activeJob = posterFetchJobs.get(activePosterFetchJobId);
      if (activeJob && !activeJob.done) {
        activeJob.cancelled = true;
        try { activeJob.abortController?.abort(); } catch (_e) { /* ignore */ }
      }
      activePosterFetchJobId = '';
    }
    posterFingerprintCache.clear();
    serverRuntime.browseRelinkCooldown.clear();
    chatEngine.closeAll();
    server.close(() => {
      if (!options.skipPidFile) removePidFile();
      if (db) {
        db.close();
        db = null;
      }
      logger.info('تم إيقاف سيرفر استراحة الكامل بنظافة');
      resolve();
    });
  });

  if (!options.disableSignalHandlers) {
    const gracefulShutdown = () => {
      console.log('\n[INFO] Shutting down Alkamel Magazine server safely...');
      closeServer().then(() => process.exit(0));
      setTimeout(() => {
        removePidFile();
        if (db) db.close();
        process.exit(0);
      }, 3000).unref();
    };
    process.on('SIGINT', gracefulShutdown);
    process.on('SIGTERM', gracefulShutdown);
    if (!serverRuntime.globalErrorHandlersAttached) {
      serverRuntime.globalErrorHandlersAttached = true;
      process.on('uncaughtException', (err) => {
        logger.error('استثناء غير معالج في السيرفر (uncaughtException)', err);
        console.error('[UNCAUGHT EXCEPTION]', err && err.stack ? err.stack : err);
      });
      process.on('unhandledRejection', (reason) => {
        logger.error('وعد مرفوض غير معالج (unhandledRejection)', reason instanceof Error ? reason : new Error(String(reason)));
        console.error('[UNHANDLED REJECTION]', reason && reason.stack ? reason.stack : reason);
      });
    }
  }

  return { app, server, port: actualPort, logger, close: closeServer };
}

if (require.main === module) {
  let startupCompleted = false;
  serverRuntime.globalErrorHandlersAttached = true;

  process.on('uncaughtException', (err) => {
    logger.error('استثناء غير معالج في السيرفر (uncaughtException)', err);
    console.error('[UNCAUGHT EXCEPTION]', err && err.stack ? err.stack : err);
    if (!startupCompleted) {
      process.exit(1);
    }
  });
  process.on('unhandledRejection', (reason) => {
    logger.error('وعد مرفوض غير معالج (unhandledRejection)', reason instanceof Error ? reason : new Error(String(reason)));
    console.error('[UNHANDLED REJECTION]', reason && reason.stack ? reason.stack : reason);
    if (!startupCompleted) {
      process.exit(1);
    }
  });

  const startOptions = {};
  if (CLI_STARTUP_ARGS.port !== undefined) startOptions.port = CLI_STARTUP_ARGS.port;
  if (CLI_STARTUP_ARGS.bindHost) startOptions.host = CLI_STARTUP_ARGS.bindHost;

  startServer(startOptions)
    .then(() => {
      startupCompleted = true;
    })
    .catch((err) => {
      logger.error('فشل تشغيل سيرفر استراحة الكامل', err);
      if (err && err.code === 'EADDRINUSE') {
        console.error(`[FATAL] المنفذ المحدد مشغول حالياً (${err.port || process.env.PORT || PORT}). اختر منفذاً آخر مثل 3000 أو 8080 أو 8090 أو 9090 عبر setup-and-run.bat أو start-magazine.bat أو المعامل --port 8080.`);
      } else if (err && err.code === 'EACCES') {
        console.error('[FATAL] المنفذ المحدد يتطلب صلاحيات المسؤول (Administrator). اختر منفذاً حراً بين 1024 و 65535 مثل 3000 أو 8080 أو 8090.');
      } else {
        console.error('[FATAL] Failed to start Alkamel Magazine server:', err && err.stack ? err.stack : err);
      }
      process.exit(1);
    });
}

module.exports = { app, startServer, parseCliStartupArgs };
