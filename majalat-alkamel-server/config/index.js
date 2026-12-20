'use strict';

const fs = require('fs');
const path = require('path');

const IS_PKG = Boolean(process.pkg);
const APP_DIR = path.resolve(__dirname, '..');
const RUNTIME_DIR = IS_PKG ? path.dirname(process.execPath) : APP_DIR;

const BUNDLED_CONFIG_PATH = path.join(__dirname, 'server.config.json');
const RUNTIME_CONFIG_PATH = IS_PKG
  ? path.join(RUNTIME_DIR, 'server.config.json')
  : BUNDLED_CONFIG_PATH;

const DEFAULT_CONFIG = {
  app: {
    name: 'مجلة الكامل',
    subtitle: 'المكتبة المحلية المتكاملة',
    version: '2.1.0',
    language: 'ar',
    direction: 'rtl',
    mode: 'offline-local-lan'
  },
  server: {
    host: '10.10.10.10',
    bindAddress: '10.10.10.10',
    port: 8080,
    autoFallbackBind: true,
    maxConnections: 200,
    keepAliveTimeoutMs: 65000
  },
  storage: {
    databaseFile: 'magazine.db',
    backupsDir: 'backups',
    uploadsDir: 'uploads',
    postersDir: 'uploads/posters',
    logsDir: 'logs',
    pidFile: 'runtime/server.pid',
    defaultLibraryDir: 'library',
    moviesRootPath: 'H:\\افلام',
    defaultMoviesScanPath: 'H:\\افلام\\افلام عربي\\2025 عربي'
  },
  windows: {
    targetOS: 'Windows 10 / 11 (x64)',
    firewallRuleName: 'Alkamel Magazine',
    scheduledTaskName: 'AlkamelMagazineServer',
    recommendedStaticIp: '10.10.10.10',
    recommendedSubnetMask: '255.255.255.0'
  }
};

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
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (!(key in process.env)) process.env[key] = val;
    }
  } catch (err) {
    console.warn('[WARN] Could not parse .env:', err.message);
  }
}

function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (err) {
    console.warn(`[WARN] Could not parse ${filePath}:`, err.message);
    return null;
  }
}

function sanitizeHost(value, fallback = '10.10.10.10') {
  const clean = String(value || '').trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '').split(':')[0];
  if (!clean) return fallback;
  if (/^[a-zA-Z0-9.-]+$/.test(clean) && clean.length <= 253) return clean;
  return fallback;
}

function sanitizeBindAddress(value, fallback = '10.10.10.10') {
  const clean = String(value || '').trim();
  if (!clean) return fallback;
  if (clean === '0.0.0.0' || clean === '::' || clean === 'localhost' || clean === '127.0.0.1') return clean;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(clean)) return clean;
  return fallback;
}

function sanitizePort(value, fallback = 8080) {
  const num = Number.parseInt(String(value ?? ''), 10);
  if (Number.isInteger(num) && num >= 1 && num <= 65535) return num;
  return fallback;
}

function sanitizePositiveInt(value, fallback, min = 1, max = 100000) {
  const num = Number.parseInt(String(value ?? ''), 10);
  if (Number.isInteger(num) && num >= min && num <= max) return num;
  return fallback;
}

function loadConfig() {
  loadEnvFile(path.join(RUNTIME_DIR, '.env'));

  const bundled = readJsonSafe(BUNDLED_CONFIG_PATH) || {};
  const runtimeOverride = RUNTIME_CONFIG_PATH !== BUNDLED_CONFIG_PATH
    ? (readJsonSafe(RUNTIME_CONFIG_PATH) || {})
    : {};

  const mergedApp = {
    ...DEFAULT_CONFIG.app,
    ...(bundled.app || {}),
    ...(runtimeOverride.app || {})
  };

  const mergedServer = {
    ...DEFAULT_CONFIG.server,
    ...(bundled.server || {}),
    ...(runtimeOverride.server || {})
  };

  const mergedStorage = {
    ...DEFAULT_CONFIG.storage,
    ...(bundled.storage || {}),
    ...(runtimeOverride.storage || {})
  };

  const mergedWindows = {
    ...DEFAULT_CONFIG.windows,
    ...(bundled.windows || {}),
    ...(runtimeOverride.windows || {})
  };

  const host = sanitizeHost(process.env.SERVER_HOST || mergedServer.host, DEFAULT_CONFIG.server.host);
  const bindAddress = sanitizeBindAddress(
    process.env.BIND_HOST || process.env.HOST || mergedServer.bindAddress,
    DEFAULT_CONFIG.server.bindAddress
  );
  const port = sanitizePort(process.env.PORT || mergedServer.port, DEFAULT_CONFIG.server.port);
  const autoFallbackBind = mergedServer.autoFallbackBind !== false;
  const maxConnections = sanitizePositiveInt(mergedServer.maxConnections, DEFAULT_CONFIG.server.maxConnections, 10, 5000);
  const keepAliveTimeoutMs = sanitizePositiveInt(mergedServer.keepAliveTimeoutMs, DEFAULT_CONFIG.server.keepAliveTimeoutMs, 5000, 300000);

  const dbPath = path.resolve(RUNTIME_DIR, process.env.DB_FILE || mergedStorage.databaseFile);
  const backupsDir = path.resolve(RUNTIME_DIR, process.env.BACKUPS_DIR || mergedStorage.backupsDir);
  const uploadsDir = path.resolve(RUNTIME_DIR, mergedStorage.uploadsDir);
  const postersDir = path.resolve(RUNTIME_DIR, mergedStorage.postersDir);
  const logsDir = path.resolve(RUNTIME_DIR, process.env.LOGS_DIR || mergedStorage.logsDir);
  const pidFile = path.resolve(RUNTIME_DIR, mergedStorage.pidFile);
  const defaultLibraryDir = path.resolve(RUNTIME_DIR, mergedStorage.defaultLibraryDir);
  const moviesRootPath = String(
    process.env.MOVIES_ROOT_PATH || mergedStorage.moviesRootPath || DEFAULT_CONFIG.storage.moviesRootPath
  ).trim();
  const defaultMoviesScanPath = String(
    process.env.MOVIES_SCAN_PATH || mergedStorage.defaultMoviesScanPath || DEFAULT_CONFIG.storage.defaultMoviesScanPath
  ).trim();

  const bundledWasmPath = path.join(APP_DIR, 'node_modules', 'sql.js', 'dist', 'sql-wasm.wasm');
  const sidecarWasmPath = path.join(RUNTIME_DIR, 'sql-wasm.wasm');
  const sqlWasmPath = fs.existsSync(bundledWasmPath)
    ? bundledWasmPath
    : (fs.existsSync(sidecarWasmPath) ? sidecarWasmPath : bundledWasmPath);

  return {
    isPkg: IS_PKG,
    appDir: APP_DIR,
    runtimeDir: RUNTIME_DIR,
    configPath: RUNTIME_CONFIG_PATH,
    publicDir: path.join(APP_DIR, 'public'),
    sqlWasmPath,
    app: mergedApp,
    server: {
      host,
      bindAddress,
      port,
      autoFallbackBind,
      maxConnections,
      keepAliveTimeoutMs
    },
    storage: {
      ...mergedStorage,
      dbPath,
      backupsDir,
      uploadsDir,
      postersDir,
      logsDir,
      pidFile,
      defaultLibraryDir,
      moviesRootPath,
      defaultMoviesScanPath
    },
    windows: mergedWindows
  };
}

function saveServerConfig({ host, bindAddress, port }) {
  const existing = readJsonSafe(RUNTIME_CONFIG_PATH) || readJsonSafe(BUNDLED_CONFIG_PATH) || DEFAULT_CONFIG;
  const next = {
    app: { ...DEFAULT_CONFIG.app, ...(existing.app || {}) },
    server: {
      ...DEFAULT_CONFIG.server,
      ...(existing.server || {}),
      host: sanitizeHost(host, existing.server?.host || DEFAULT_CONFIG.server.host),
      bindAddress: sanitizeBindAddress(bindAddress, existing.server?.bindAddress || DEFAULT_CONFIG.server.bindAddress),
      port: sanitizePort(port, existing.server?.port || DEFAULT_CONFIG.server.port)
    },
    storage: { ...DEFAULT_CONFIG.storage, ...(existing.storage || {}) },
    windows: { ...DEFAULT_CONFIG.windows, ...(existing.windows || {}) }
  };

  try {
    fs.mkdirSync(path.dirname(RUNTIME_CONFIG_PATH), { recursive: true });
    fs.writeFileSync(RUNTIME_CONFIG_PATH, JSON.stringify(next, null, 2) + '\n', 'utf8');
    return { saved: true, path: RUNTIME_CONFIG_PATH, server: next.server };
  } catch (err) {
    console.warn('[WARN] Could not persist server.config.json:', err.message);
    return { saved: false, error: err.message, path: RUNTIME_CONFIG_PATH, server: next.server };
  }
}

module.exports = {
  DEFAULT_CONFIG,
  loadConfig,
  saveServerConfig,
  sanitizeHost,
  sanitizeBindAddress,
  sanitizePort
};
