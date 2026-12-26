'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const IS_PKG = Boolean(process.pkg);
const IS_SINGLE_EXE = IS_PKG || process.env.ALKAMEL_SINGLE_EXE === '1';
const APP_DIR = path.resolve(__dirname, '..');
const ENV_DATA_DIR = String(process.env.ALKAMEL_DATA_DIR || '').trim();

function resolveSafeRuntimeDir() {
  const preferred = ENV_DATA_DIR
    ? path.resolve(ENV_DATA_DIR)
    : (IS_PKG ? path.dirname(process.execPath) : APP_DIR);

  if (!IS_SINGLE_EXE && !ENV_DATA_DIR) {
    return preferred;
  }

  const candidates = [preferred];
  const localAppData = process.env.LOCALAPPDATA || process.env.APPDATA || '';
  if (localAppData) {
    candidates.push(path.join(localAppData, 'AlkamelStraha'));
  }
  candidates.push(path.join(os.tmpdir(), 'AlkamelStraha'));

  for (const dir of candidates) {
    if (!dir) continue;
    try {
      fs.mkdirSync(dir, { recursive: true });
      const probe = path.join(dir, `.alkamel-probe-${process.pid}`);
      fs.writeFileSync(probe, 'ok', 'utf8');
      try { fs.unlinkSync(probe); } catch (_e) { /* ignore */ }
      if (dir !== preferred) {
        console.warn(`[WARN] Runtime directory "${preferred}" is not writable; using fallback "${dir}".`);
      }
      return dir;
    } catch (_err) {
      // Try next candidate
    }
  }
  return preferred;
}

const RUNTIME_DIR = resolveSafeRuntimeDir();

const BUNDLED_CONFIG_PATH = path.join(__dirname, 'server.config.json');
const RUNTIME_CONFIG_PATH = (IS_PKG || Boolean(ENV_DATA_DIR))
  ? path.join(RUNTIME_DIR, 'server.config.json')
  : BUNDLED_CONFIG_PATH;

const SUGGESTED_PORTS = [3000, 8080, 8090, 9090];
const MIN_CUSTOM_PORT = 1024;
const MAX_CUSTOM_PORT = 65535;

const DEFAULT_CONFIG = {
  app: {
    name: 'استراحة الكامل',
    subtitle: 'المكتبة المحلية المتكاملة',
    version: '2.1.0',
    language: 'ar',
    direction: 'rtl',
    mode: 'offline-local-lan'
  },
  server: {
    host: '10.10.10.10',
    bindAddress: '10.10.10.10',
    port: 3000,
    suggestedPorts: [...SUGGESTED_PORTS],
    allowPort80: true,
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
  if (clean === '0.0.0.0' || clean === '::' || clean.startsWith('169.254.')) return fallback;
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

function sanitizePort(value, fallback = 3000) {
  const num = Number.parseInt(String(value ?? ''), 10);
  if (Number.isInteger(num) && num >= 1 && num <= 65535) return num;
  return fallback;
}

function validateUserPort(value, { allowPort80 = true } = {}) {
  const raw = String(value ?? '').trim();
  if (!/^\d{1,5}$/.test(raw)) {
    return {
      valid: false,
      port: null,
      isPrivilegedPort80: false,
      error: 'رقم البورت غير صالح. أدخل رقماً صحيحاً بين 1024 و 65535 (أو 80 عند الطلب فقط).'
    };
  }
  const num = Number.parseInt(raw, 10);
  if (num === 80) {
    if (!allowPort80) {
      return {
        valid: false,
        port: null,
        isPrivilegedPort80: true,
        error: 'المنفذ 80 غير مفعل حالياً. اختر منفذاً بين 1024 و 65535 مثل 3000 أو 8080 أو 8090 أو 9090.'
      };
    }
    return { valid: true, port: 80, isPrivilegedPort80: true, error: null };
  }
  if (num < MIN_CUSTOM_PORT || num > MAX_CUSTOM_PORT) {
    return {
      valid: false,
      port: null,
      isPrivilegedPort80: false,
      error: 'يجب اختيار رقم بورت حر بين 1024 و 65535 (أو المنفذ 80 عند الطلب فقط).'
    };
  }
  return { valid: true, port: num, isPrivilegedPort80: false, error: null };
}

function normalizeSuggestedPorts(list) {
  if (!Array.isArray(list) || list.length === 0) return [...SUGGESTED_PORTS];
  const clean = [];
  for (const item of list) {
    const res = validateUserPort(item, { allowPort80: false });
    if (res.valid && !clean.includes(res.port)) clean.push(res.port);
  }
  return clean.length > 0 ? clean : [...SUGGESTED_PORTS];
}

function sanitizePositiveInt(value, fallback, min = 1, max = 100000) {
  const num = Number.parseInt(String(value ?? ''), 10);
  if (Number.isInteger(num) && num >= min && num <= max) return num;
  return fallback;
}

function loadConfig() {
  loadEnvFile(path.join(RUNTIME_DIR, '.env'));

  const bundled = readJsonSafe(BUNDLED_CONFIG_PATH) || {};
  let runtimeOverride = {};
  if (RUNTIME_CONFIG_PATH !== BUNDLED_CONFIG_PATH) {
    if (!fs.existsSync(RUNTIME_CONFIG_PATH)) {
      try {
        fs.mkdirSync(path.dirname(RUNTIME_CONFIG_PATH), { recursive: true });
        const initialCfg = {
          app: { ...DEFAULT_CONFIG.app, ...(bundled.app || {}) },
          server: { ...DEFAULT_CONFIG.server, ...(bundled.server || {}) },
          storage: { ...DEFAULT_CONFIG.storage, ...(bundled.storage || {}) },
          windows: { ...DEFAULT_CONFIG.windows, ...(bundled.windows || {}) }
        };
        fs.writeFileSync(RUNTIME_CONFIG_PATH, JSON.stringify(initialCfg, null, 2) + '\n', 'utf8');
      } catch (_err) {
        // Non-fatal: continue safely with in-memory defaults
      }
    }
    runtimeOverride = readJsonSafe(RUNTIME_CONFIG_PATH) || {};
  }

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

  const isHeadless = process.env.ALKAMEL_HEADLESS === '1';
  const explicitEnvBind = process.env.BIND_HOST || process.env.HOST || '';
  const host = sanitizeHost(process.env.SERVER_HOST || mergedServer.host, DEFAULT_CONFIG.server.host);
  const bindAddress = sanitizeBindAddress(
    explicitEnvBind || (isHeadless ? '0.0.0.0' : mergedServer.bindAddress),
    isHeadless ? '0.0.0.0' : DEFAULT_CONFIG.server.bindAddress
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
    isPkg: IS_SINGLE_EXE,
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
      suggestedPorts: normalizeSuggestedPorts(mergedServer.suggestedPorts),
      allowPort80: mergedServer.allowPort80 !== false,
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

function updateExistingEnvPort(port) {
  const envPath = path.join(RUNTIME_DIR, '.env');
  if (!fs.existsSync(envPath)) return { updated: false, path: envPath };
  try {
    const raw = fs.readFileSync(envPath, 'utf8');
    const eol = raw.includes('\r\n') ? '\r\n' : '\n';
    if (/^\s*PORT\s*=/m.test(raw)) {
      const updated = raw.replace(/^\s*PORT\s*=.*$/m, `PORT=${port}`);
      fs.writeFileSync(envPath, updated, 'utf8');
    } else {
      const suffix = raw.endsWith('\n') || raw.length === 0 ? '' : eol;
      fs.writeFileSync(envPath, `${raw}${suffix}PORT=${port}${eol}`, 'utf8');
    }
    return { updated: true, path: envPath };
  } catch (err) {
    console.warn('[WARN] Could not sync PORT in .env:', err.message);
    return { updated: false, path: envPath, error: err.message };
  }
}

function saveServerConfig({ host, bindAddress, port }) {
  const existing = readJsonSafe(RUNTIME_CONFIG_PATH) || readJsonSafe(BUNDLED_CONFIG_PATH) || DEFAULT_CONFIG;
  const cleanPort = sanitizePort(port, existing.server?.port || DEFAULT_CONFIG.server.port);
  const next = {
    app: { ...DEFAULT_CONFIG.app, ...(existing.app || {}) },
    server: {
      ...DEFAULT_CONFIG.server,
      ...(existing.server || {}),
      host: sanitizeHost(host, existing.server?.host || DEFAULT_CONFIG.server.host),
      bindAddress: sanitizeBindAddress(bindAddress, existing.server?.bindAddress || DEFAULT_CONFIG.server.bindAddress),
      port: cleanPort,
      suggestedPorts: normalizeSuggestedPorts(existing.server?.suggestedPorts),
      allowPort80: existing.server?.allowPort80 !== false
    },
    storage: { ...DEFAULT_CONFIG.storage, ...(existing.storage || {}) },
    windows: { ...DEFAULT_CONFIG.windows, ...(existing.windows || {}) }
  };

  try {
    const serialized = JSON.stringify(next, null, 2) + '\n';
    fs.mkdirSync(path.dirname(RUNTIME_CONFIG_PATH), { recursive: true });
    fs.writeFileSync(RUNTIME_CONFIG_PATH, serialized, 'utf8');

    // Keep sidecar config/server.config.json in sync when running standalone .exe
    const runtimeConfigDirFile = path.join(RUNTIME_DIR, 'config', 'server.config.json');
    if (runtimeConfigDirFile !== RUNTIME_CONFIG_PATH && fs.existsSync(runtimeConfigDirFile)) {
      try {
        fs.writeFileSync(runtimeConfigDirFile, serialized, 'utf8');
      } catch (_e) {
        // Non-fatal
      }
    }

    const envSync = updateExistingEnvPort(cleanPort);
    return {
      saved: true,
      path: RUNTIME_CONFIG_PATH,
      envUpdated: envSync.updated,
      server: next.server
    };
  } catch (err) {
    console.warn('[WARN] Could not persist server.config.json:', err.message);
    return { saved: false, envUpdated: false, error: err.message, path: RUNTIME_CONFIG_PATH, server: next.server };
  }
}

module.exports = {
  SUGGESTED_PORTS,
  MIN_CUSTOM_PORT,
  MAX_CUSTOM_PORT,
  DEFAULT_CONFIG,
  loadConfig,
  saveServerConfig,
  sanitizeHost,
  sanitizeBindAddress,
  sanitizePort,
  validateUserPort
};
