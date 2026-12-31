'use strict';

const fs = require('fs');
const path = require('path');
const mime = require('mime-types');
const { recordScanError, clearSectionScanErrors, buildItemSearchFields, normalizePathNorm } = require('./db');

const MAX_SCAN_DEPTH = 18;

// ============================================================================
// Per-Path Concurrency Lock (Mutex / FIFO Queue)
// Prevents overlapping full/fallback indexing runs from colliding on the same path.
// ============================================================================
const activePathScanLocks = new Map(); // pathNormKey -> { owner, acquiredAtMs }
const pathScanQueues = new Map(); // pathNormKey -> Promise tail

function makePathLockKey(rawPath) {
  const norm = normalizePathNorm(rawPath);
  if (norm) return norm;
  return canonicalPathKey(rawPath);
}

function isPathScanLocked(rawPath) {
  const key = makePathLockKey(rawPath);
  if (!key) return false;
  return activePathScanLocks.has(key);
}

function tryAcquirePathScanLock(rawPath, owner = 'scan') {
  const key = makePathLockKey(rawPath);
  if (!key) return { acquired: true, key: '' };
  if (activePathScanLocks.has(key)) {
    return { acquired: false, key, holder: activePathScanLocks.get(key) };
  }
  activePathScanLocks.set(key, { owner: String(owner || 'scan'), acquiredAtMs: Date.now() });
  return { acquired: true, key };
}

function releasePathScanLock(rawPathOrKey) {
  if (!rawPathOrKey) return;
  if (activePathScanLocks.has(rawPathOrKey)) {
    activePathScanLocks.delete(rawPathOrKey);
    return;
  }
  const key = makePathLockKey(rawPathOrKey);
  if (key) activePathScanLocks.delete(key);
}

async function withPathScanLock(rawPath, taskFn, owner = 'async-scan') {
  const key = makePathLockKey(rawPath);
  if (!key || typeof taskFn !== 'function') {
    return typeof taskFn === 'function' ? taskFn() : undefined;
  }
  const prevTail = pathScanQueues.get(key) || Promise.resolve();
  let releaseQueue;
  const currentDone = new Promise((resolve) => { releaseQueue = resolve; });
  const nextTail = prevTail.catch(() => {}).then(() => currentDone);
  pathScanQueues.set(key, nextTail);

  try {
    await prevTail.catch(() => {});
    activePathScanLocks.set(key, { owner: String(owner || 'async-scan'), acquiredAtMs: Date.now() });
    return await taskFn();
  } finally {
    activePathScanLocks.delete(key);
    releaseQueue();
    if (pathScanQueues.get(key) === nextTail) {
      pathScanQueues.delete(key);
    }
  }
}

function getActivePathScanLocks() {
  return Array.from(activePathScanLocks.entries()).map(([pathKey, meta]) => ({
    pathKey,
    owner: meta.owner,
    acquiredAtMs: meta.acquiredAtMs
  }));
}

const NON_PLAYABLE_HELPER_SUBDIR_RE = /^(?:sample|samples|extras?|featurettes?|trailers?|proof|nfo|artwork|posters?|covers?|thumbs?|thumbnails?|backdrops?|fanart|metadata|screenshots?|screens|cd\s*covers?|scans?|@eadir|#recycle|system volume information)$/i;

function isNonPlayableEmptyHelperDir(entryName, fullPath) {
  const lower = String(entryName || '').normalize('NFC').trim().toLowerCase();
  if (!lower) return true;
  if (SUBTITLE_SUBDIR_NAMES.has(lower)) return true;
  if (NON_PLAYABLE_HELPER_SUBDIR_RE.test(lower)) {
    return !directoryContainsVideo(fullPath, 1);
  }
  // Ignore completely empty folders (0 files & 0 subdirs) during on-demand fallback so users never see empty dead-end cards
  try {
    const entries = fs.readdirSync(fullPath, { withFileTypes: true });
    const useful = entries.filter((e) => !e.isSymbolicLink() && !shouldIgnoreEntry(e.name));
    if (useful.length === 0) return true;
  } catch (_e) { /* unreadable handled by caller */ }
  return false;
}

const VIDEO_EXTENSIONS = new Set([
  '.mp4', '.mkv', '.avi', '.mov', '.webm', '.m4v', '.ogv', '.ts', '.m2ts', '.flv', '.wmv', '.mpg', '.mpeg', '.3gp', '.rm', '.rmvb'
]);
const SUBTITLE_EXTENSIONS = new Set([
  '.srt', '.ass', '.ssa', '.sub', '.vtt'
]);
const AUDIO_EXTENSIONS = new Set([
  '.mp3', '.wav', '.flac', '.aac', '.m4a', '.ogg', '.opus', '.wma'
]);
const ARTICLE_EXTENSIONS = new Set(['.txt', '.md']);
const DOWNLOAD_EXTENSIONS = new Set([
  '.apk', '.xapk', '.zip', '.rar', '.7z', '.tar', '.gz', '.iso', '.exe', '.msi',
  '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.epub', '.bin', '.dmg', '.obb', '.ipa'
]);
const IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif']);

const FOLDER_POSTER_CANDIDATES = [
  'poster.jpg', 'poster.jpeg', 'poster.png', 'poster.webp',
  'cover.jpg', 'cover.jpeg', 'cover.png', 'cover.webp',
  'folder.jpg', 'folder.jpeg', 'folder.png', 'folder.webp',
  'thumb.jpg', 'thumb.png', 'thumb.webp'
];
const FOLDER_POSTER_SET = new Set(FOLDER_POSTER_CANDIDATES);

const SUBTITLE_SUBDIR_NAMES = new Set([
  'subs', 'sub', 'subtitles', 'subtitle', 'captions', 'ترجمة', 'الترجمة', 'ترجمات'
]);

const IGNORED_NAMES = new Set([
  'desktop.ini', 'thumbs.db', '.ds_store', 'ehthumbs.db', '$recycle.bin',
  'system volume information', 'pagefile.sys', 'hiberfil.sys'
]);
const IGNORED_EXTENSIONS = new Set([
  '.part', '.crdownload', '.tmp', '.temp', '.bak', '.db', '.db-journal', '.db-wal',
  '.nfo', '.idx', '.lnk', '.url', '.ini', '.log'
]);

const CUSTOM_MIME_MAP = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.ogv': 'video/ogg',
  '.ts': 'video/mp2t',
  '.m2ts': 'video/mp2t',
  '.flv': 'video/x-flv',
  '.wmv': 'video/x-ms-wmv',
  '.mpg': 'video/mpeg',
  '.mpeg': 'video/mpeg',
  '.rm': 'application/vnd.rn-realmedia',
  '.rmvb': 'application/vnd.rn-realmedia',
  '.3gp': 'video/3gpp',
  '.srt': 'application/x-subrip; charset=utf-8',
  '.ass': 'text/x-ssa; charset=utf-8',
  '.ssa': 'text/x-ssa; charset=utf-8',
  '.sub': 'text/plain; charset=utf-8',
  '.vtt': 'text/vtt; charset=utf-8',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.wav': 'audio/wav',
  '.flac': 'audio/flac',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/opus',
  '.apk': 'application/vnd.android.package-archive',
  '.zip': 'application/zip',
  '.rar': 'application/vnd.rar',
  '.7z': 'application/x-7z-compressed',
  '.iso': 'application/x-iso9660-image',
  '.exe': 'application/vnd.microsoft.portable-executable',
  '.msi': 'application/x-msi',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
};

function getMimeType(filePath) {
  const ext = path.extname(filePath || '').toLowerCase();
  if (CUSTOM_MIME_MAP[ext]) return CUSTOM_MIME_MAP[ext];
  return mime.lookup(ext) || 'application/octet-stream';
}

function classifyFileExtension(ext) {
  const lower = String(ext || '').toLowerCase();
  if (VIDEO_EXTENSIONS.has(lower)) return 'video';
  if (SUBTITLE_EXTENSIONS.has(lower)) return 'subtitle';
  if (IMAGE_EXTENSIONS.has(lower)) return 'image';
  if (AUDIO_EXTENSIONS.has(lower)) return 'audio';
  if (ARTICLE_EXTENSIONS.has(lower)) return 'article';
  if (DOWNLOAD_EXTENSIONS.has(lower)) return 'download';
  return null;
}

function isWindowsDrivePath(input) {
  return /^[a-zA-Z]:[\\/]/.test(String(input || '').trim());
}

function normalizeDiskPath(inputPath) {
  let raw = String(inputPath || '').trim();
  if (!raw) return '';
  if ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))) {
    raw = raw.slice(1, -1).trim();
  }
  raw = raw.normalize('NFC');

  // Preserve Windows drive paths (e.g. H:\افلام\افلام عربي\2025 عربي) cleanly even on non-Windows hosts
  if (isWindowsDrivePath(raw)) {
    const drive = raw[0].toUpperCase();
    const rest = raw.slice(2).replace(/[\\/]+/g, '\\');
    const winNorm = `${drive}:${rest.startsWith('\\') ? rest : '\\' + rest}`;
    if (winNorm.length > 3 && winNorm.endsWith('\\')) {
      return winNorm.slice(0, -1);
    }
    return winNorm;
  }

  const resolved = path.resolve(raw).normalize('NFC');
  if (resolved.length > 3 && (resolved.endsWith('\\') || resolved.endsWith('/'))) {
    return resolved.slice(0, -1);
  }
  return resolved;
}

function canonicalPathKey(inputPath) {
  const norm = normalizeDiskPath(inputPath);
  if (!norm) return '';
  if (process.platform === 'win32' || isWindowsDrivePath(norm)) {
    return norm.replace(/\//g, '\\').toLowerCase();
  }
  return norm;
}

function isPathInsideRoot(targetPath, rootPath) {
  const t = canonicalPathKey(targetPath);
  const r = canonicalPathKey(rootPath);
  if (!t || !r) return false;
  const sep = isWindowsDrivePath(r) ? '\\' : path.sep;
  const rTrim = r.endsWith(sep) ? r : r + sep;
  return t === r || t.startsWith(rTrim);
}

function isStrictSubPath(childPath, parentPath) {
  const c = canonicalPathKey(childPath);
  const p = canonicalPathKey(parentPath);
  if (!c || !p || c === p) return false;
  return isPathInsideRoot(c, p);
}

function isBlockedSystemPath(resolvedPath) {
  const raw = String(resolvedPath || '');
  if (!raw || raw.includes('\0')) return true;
  if (/^[\\/]{2}/.test(raw.trim())) return true;
  if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(raw)) return true;

  const lower = raw.replace(/\\/g, '/').toLowerCase();
  const winBlocked = [
    /^[a-z]:\/windows(\/|$)/i,
    /^[a-z]:\/program files(\s*\(x86\))?(\/|$)/i,
    /^[a-z]:\/programdata(\/|$)/i,
    /^[a-z]:\/users(\/|$)/i,
    /^[a-z]:\/boot(\/|$)/i,
    /^[a-z]:\/recovery(\/|$)/i,
    /^[a-z]:\/perflogs(\/|$)/i,
    /^[a-z]:\/\$recycle\.bin(\/|$)/i,
    /^[a-z]:\/system volume information(\/|$)/i,
    /^[a-z]:\/(?:pagefile|hiberfil|swapfile)\.sys$/i
  ];
  if (winBlocked.some((re) => re.test(lower))) return true;

  const unixBlocked = ['/etc', '/proc', '/sys', '/dev', '/root', '/boot', '/bin', '/sbin', '/usr/bin', '/usr/sbin', '/var/log'];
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

  return roots.some((root) => isPathInsideRoot(resolvedPath, root));
}

function shouldIgnoreEntry(name) {
  const lower = String(name || '').toLowerCase();
  if (!lower || lower.startsWith('.') || lower.startsWith('~$')) return true;
  return IGNORED_NAMES.has(lower);
}

function cleanDisplayTitle(rawName, isFolder = false) {
  let title = String(rawName || '').normalize('NFC').trim();
  if (!isFolder) {
    const ext = path.extname(title);
    if (ext && ext.length <= 8) {
      title = title.slice(0, -ext.length);
    }
  }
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

function parseScanPaths(scanPathsJson) {
  try {
    const arr = JSON.parse(scanPathsJson || '[]');
    if (!Array.isArray(arr)) return [];
    const seen = new Set();
    const out = [];
    for (const item of arr) {
      const norm = normalizeDiskPath(item);
      const key = canonicalPathKey(norm);
      if (norm && key && !seen.has(key)) {
        seen.add(key);
        out.push(norm);
      }
    }
    return out;
  } catch (_e) {
    return [];
  }
}

function parseMovieAssetsJson(rawJson) {
  const empty = { videos: [], subtitles: [], images: [] };
  if (!rawJson) return empty;
  try {
    const parsed = typeof rawJson === 'string' ? JSON.parse(rawJson) : rawJson;
    if (!parsed || typeof parsed !== 'object') return empty;
    return {
      videos: Array.isArray(parsed.videos) ? parsed.videos : [],
      subtitles: Array.isArray(parsed.subtitles) ? parsed.subtitles : [],
      images: Array.isArray(parsed.images) ? parsed.images : []
    };
  } catch (_e) {
    return empty;
  }
}

/**
 * Scores an image inside a movie folder to prioritize advertisement/poster/cover artwork
 * without requiring the filename to match the video filename.
 */
function scorePosterCandidate(img) {
  const name = String(img.name || '').normalize('NFC').toLowerCase();
  const ext = path.extname(name);
  const stem = ext ? name.slice(0, -ext.length) : name;
  let score = 0;

  if (/^(poster|cover|folder|front|بوستر|غلاف|اعلان|إعلان|ملصق|promo|ad)$/.test(stem)) {
    score += 150;
  } else if (/(poster|cover|front|promo|keyart|artwork|بوستر|غلاف|اعلان|إعلان|ملصق|دعاية|بوست|banner)/.test(stem)) {
    score += 110;
  } else if (/(folder|thumb|main|pic|img|image)/.test(stem)) {
    score += 45;
  }

  if (/(sample|screenshot|screen|snap|still|frame|backdrop|fanart|logo|clearart)/.test(stem)) {
    score -= 25;
  }

  if (ext === '.jpg' || ext === '.jpeg' || ext === '.webp' || ext === '.png') {
    score += 15;
  }

  // Tie-break slightly toward higher resolution (larger file size up to +20 pts)
  const sizeKb = Math.min(2000, Math.round(Number(img.size || 0) / 1024));
  score += Math.min(20, Math.floor(sizeKb / 100));
  return score;
}

function selectBestPosterImage(images) {
  if (!Array.isArray(images) || images.length === 0) return null;
  const ranked = [...images].sort((a, b) => {
    const diff = scorePosterCandidate(b) - scorePosterCandidate(a);
    if (diff !== 0) return diff;
    const sizeDiff = Number(b.size || 0) - Number(a.size || 0);
    if (sizeDiff !== 0) return sizeDiff;
    return naturalCompare(a.name, b.name);
  });
  return ranked[0] || null;
}

function scoreVideoCandidate(vid) {
  const name = String(vid.name || '').normalize('NFC').toLowerCase();
  const ext = path.extname(name);
  let score = 0;

  // Strongly penalize trailers / samples / promos so the full movie is chosen by default
  if (/(sample|trailer|teaser|preview|promo|clip|تريلر|برومو|مقطع|اعلان|إعلان)/.test(name)) {
    score -= 500;
  }
  if (ext === '.mp4' || ext === '.m4v') score += 15;
  else if (ext === '.mkv') score += 10;
  else if (ext === '.mov' || ext === '.avi') score += 5;
  return score;
}

function selectBestVideoFile(videos) {
  if (!Array.isArray(videos) || videos.length === 0) return null;
  const ranked = [...videos].sort((a, b) => {
    const scoreDiff = scoreVideoCandidate(b) - scoreVideoCandidate(a);
    // If one is clearly a trailer/sample and the other isn't, respect the score
    if (Math.abs(scoreDiff) >= 100) return scoreDiff;
    // Otherwise prefer the largest video file (full movie vs small clip)
    const sizeDiff = Number(b.size || 0) - Number(a.size || 0);
    if (sizeDiff !== 0) return sizeDiff;
    if (scoreDiff !== 0) return scoreDiff;
    return naturalCompare(a.name, b.name);
  });
  return ranked[0] || null;
}

function scoreSubtitleCandidate(sub) {
  const name = String(sub.name || '').normalize('NFC').toLowerCase();
  const ext = path.extname(name);
  let score = 0;

  if (/(^|[._\-\s])(ar|ara|arb|arabic|عرب|عربي|عربية|مترجم)($|[._\-\s])/.test(name) || /(عرب|مترجم|arabic)/.test(name)) {
    score += 100;
  }
  if (ext === '.vtt') score += 30;
  else if (ext === '.srt') score += 25;
  else if (ext === '.ass' || ext === '.ssa') score += 15;
  else if (ext === '.sub') score += 10;
  return score;
}

function selectBestSubtitleFile(subtitles) {
  if (!Array.isArray(subtitles) || subtitles.length === 0) return null;
  const ranked = [...subtitles].sort((a, b) => {
    const diff = scoreSubtitleCandidate(b) - scoreSubtitleCandidate(a);
    if (diff !== 0) return diff;
    return naturalCompare(a.name, b.name);
  });
  return ranked[0] || null;
}

function findFolderPosterFile(entries, dirPath) {
  const candidates = [];
  for (const entry of entries) {
    if (!entry.isFile() || entry.isSymbolicLink() || shouldIgnoreEntry(entry.name)) continue;
    const ext = path.extname(entry.name).toLowerCase();
    if (!IMAGE_EXTENSIONS.has(ext)) continue;
    const fullPath = normalizeDiskPath(path.join(dirPath, entry.name));
    let size = 0;
    try { size = Number(fs.statSync(fullPath).size || 0); } catch (_e) { /* ignore */ }
    candidates.push({ name: entry.name, path: fullPath, ext, size });
  }
  const best = selectBestPosterImage(candidates);
  return best ? best.path : '';
}

function listAvailableDrives(fallbackDir) {
  if (process.platform === 'win32') {
    const drives = [];
    for (let code = 65; code <= 90; code++) {
      const letter = String.fromCharCode(code);
      const drivePath = `${letter}:\\`;
      try {
        if (fs.existsSync(drivePath)) {
          const label = `القرص (${letter}:)`;
          drives.push({ name: label, label, path: drivePath });
        }
      } catch (_e) { /* ignore */ }
    }
    return drives;
  }
  return [
    { name: 'مجلد المكتبة الافتراضي', label: 'مجلد المكتبة الافتراضي', path: fallbackDir },
    { name: 'الجذر (/)', label: 'الجذر (/)', path: '/' }
  ];
}

/**
 * Decodes subtitle buffers supporting UTF-8 (with or without BOM) and Windows-1256 (Arabic ANSI).
 */
function decodeSubtitleBuffer(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || '');
  if (buf.length >= 2 && buf[0] === 0xFF && buf[1] === 0xFE) {
    return buf.subarray(2).toString('utf16le');
  }
  const utf8Text = buf.toString('utf8').replace(/^\uFEFF/, '');
  // If UTF-8 decoding produces replacement chars (common for Windows-1256 Arabic .srt files), decode as windows-1256
  if (utf8Text.includes('\uFFFD')) {
    try {
      const cp1256 = new TextDecoder('windows-1256', { fatal: false }).decode(buf);
      if (cp1256 && !cp1256.includes('\uFFFD')) return cp1256.replace(/^\uFEFF/, '');
    } catch (_e) { /* fallback to utf8 */ }
  }
  return utf8Text;
}

function formatAssTimeToVtt(assTime) {
  const m = String(assTime || '').trim().match(/^(\d+):(\d{1,2}):(\d{1,2})[.,](\d{1,3})$/);
  if (!m) return null;
  const hh = String(m[1]).padStart(2, '0');
  const mm = String(m[2]).padStart(2, '0');
  const ss = String(m[3]).padStart(2, '0');
  const frac = m[4].length === 2 ? `${m[4]}0` : m[4].padEnd(3, '0').slice(0, 3);
  return `${hh}:${mm}:${ss}.${frac}`;
}

function formatSecondsToVtt(totalSec) {
  const ms = Math.max(0, Math.round(totalSec * 1000));
  const hh = String(Math.floor(ms / 3600000)).padStart(2, '0');
  const mm = String(Math.floor((ms % 3600000) / 60000)).padStart(2, '0');
  const ss = String(Math.floor((ms % 60000) / 1000)).padStart(2, '0');
  const rem = String(ms % 1000).padStart(3, '0');
  return `${hh}:${mm}:${ss}.${rem}`;
}

/**
 * Converts SRT, ASS, SSA, SUB, or VTT subtitle buffer into clean WebVTT for HTML5 <video><track>.
 */
function convertSubtitleBufferToVtt(buffer, extension = '.srt') {
  const ext = String(extension || '').toLowerCase();
  const raw = decodeSubtitleBuffer(buffer).replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();

  if (ext === '.vtt') {
    return /^WEBVTT/i.test(raw) ? `${raw}\n` : `WEBVTT\n\n${raw}\n`;
  }

  if (ext === '.srt') {
    const converted = raw.replace(
      /(\d{1,2}:\d{2}:\d{2}),(\d{1,3})\s*-->\s*(\d{1,2}:\d{2}:\d{2}),(\d{1,3})/g,
      (_, s1, m1, s2, m2) => `${s1.padStart(8, '0')}.${m1.padEnd(3, '0')} --> ${s2.padStart(8, '0')}.${m2.padEnd(3, '0')}`
    );
    return `WEBVTT\n\n${converted}\n`;
  }

  if (ext === '.ass' || ext === '.ssa') {
    const cues = [];
    for (const line of raw.split('\n')) {
      if (!/^Dialogue:/i.test(line)) continue;
      const body = line.replace(/^Dialogue:\s*/i, '');
      const parts = body.split(',');
      if (parts.length < 10) continue;
      const start = formatAssTimeToVtt(parts[1]);
      const end = formatAssTimeToVtt(parts[2]);
      if (!start || !end) continue;
      const text = parts
        .slice(9)
        .join(',')
        .replace(/\{[^}]*\}/g, '')
        .replace(/\\N|\\n/g, '\n')
        .replace(/\\h/g, ' ')
        .trim();
      if (text) cues.push(`${start} --> ${end}\n${text}`);
    }
    return `WEBVTT\n\n${cues.join('\n\n')}\n`;
  }

  if (ext === '.sub') {
    const cues = [];
    const lines = raw.split('\n');
    const fps = 25;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      // MicroDVD format: {100}{200}Subtitle line|Second line
      const mdvd = line.match(/^\{(\d+)\}\{(\d+)\}(.+)$/);
      if (mdvd) {
        const start = formatSecondsToVtt(Number(mdvd[1]) / fps);
        const end = formatSecondsToVtt(Number(mdvd[2]) / fps);
        const text = mdvd[3].replace(/\{[^}]*\}/g, '').replace(/\|/g, '\n').trim();
        if (text) cues.push(`${start} --> ${end}\n${text}`);
        continue;
      }
      // SubViewer format: 00:01:02.00,00:01:05.00 \n Text[br]Text
      const sv = line.match(/^(\d{1,2}:\d{2}:\d{2}\.\d{1,3})\s*,\s*(\d{1,2}:\d{2}:\d{2}\.\d{1,3})$/);
      if (sv && i + 1 < lines.length) {
        const start = formatAssTimeToVtt(sv[1]);
        const end = formatAssTimeToVtt(sv[2]);
        const textLines = [];
        while (i + 1 < lines.length && lines[i + 1].trim() !== '') {
          i += 1;
          textLines.push(lines[i].replace(/\[br\]/gi, '\n').trim());
        }
        const text = textLines.join('\n').trim();
        if (start && end && text) cues.push(`${start} --> ${end}\n${text}`);
      }
    }
    return `WEBVTT\n\n${cues.join('\n\n')}\n`;
  }

  return `WEBVTT\n\n${raw}\n`;
}

/**
 * Inspects a directory strictly read-only and classifies direct files (and subtitle subfolders)
 * strictly by file extension — never requiring matching filenames.
 */
function inspectMovieDirectory(dirPath, entries, reportError) {
  const videos = [];
  const subtitles = [];
  const images = [];
  const otherSubdirs = [];
  let latestMtimeMs = 0;

  function statReadableFile(filePath, fileName) {
    try {
      fs.accessSync(filePath, fs.constants.R_OK);
      const st = fs.statSync(filePath);
      const mtimeMs = Math.round(st.mtimeMs || 0);
      if (mtimeMs > latestMtimeMs) latestMtimeMs = mtimeMs;
      return { size: Number(st.size || 0), mtimeMs };
    } catch (err) {
      reportError(filePath, err.code || 'FILE_UNREADABLE', `تعذر قراءة الملف ${fileName}: ${err.message}`);
      return null;
    }
  }

  for (const entry of entries) {
    if (entry.isSymbolicLink() || shouldIgnoreEntry(entry.name)) continue;
    const fullPath = normalizeDiskPath(path.join(dirPath, entry.name));

    if (entry.isDirectory()) {
      const lowerDir = entry.name.normalize('NFC').toLowerCase();
      if (SUBTITLE_SUBDIR_NAMES.has(lowerDir)) {
        try {
          const subEntries = fs.readdirSync(fullPath, { withFileTypes: true });
          for (const se of subEntries) {
            if (!se.isFile() || se.isSymbolicLink() || shouldIgnoreEntry(se.name)) continue;
            const ext = path.extname(se.name).toLowerCase();
            if (!SUBTITLE_EXTENSIONS.has(ext)) continue;
            const subFullPath = normalizeDiskPath(path.join(fullPath, se.name));
            const st = statReadableFile(subFullPath, `${entry.name}/${se.name}`);
            if (!st) continue;
            subtitles.push({
              name: `${entry.name}/${se.name}`,
              displayName: se.name.normalize('NFC'),
              path: subFullPath,
              ext,
              size: st.size,
              sizeFormatted: formatFileSize(st.size),
              mimeType: getMimeType(subFullPath)
            });
          }
        } catch (err) {
          reportError(fullPath, err.code || 'DIR_UNREADABLE', `تعذر قراءة مجلد الترجمة ${fullPath}: ${err.message}`);
        }
      } else {
        otherSubdirs.push(entry);
      }
      continue;
    }

    if (!entry.isFile()) continue;
    const ext = path.extname(entry.name).toLowerCase();
    if (IGNORED_EXTENSIONS.has(ext)) continue;

    if (VIDEO_EXTENSIONS.has(ext)) {
      const st = statReadableFile(fullPath, entry.name);
      if (!st) continue;
      videos.push({
        name: entry.name.normalize('NFC'),
        displayName: cleanDisplayTitle(entry.name, false),
        path: fullPath,
        ext,
        size: st.size,
        sizeFormatted: formatFileSize(st.size),
        mimeType: getMimeType(fullPath)
      });
    } else if (SUBTITLE_EXTENSIONS.has(ext)) {
      const st = statReadableFile(fullPath, entry.name);
      if (!st) continue;
      subtitles.push({
        name: entry.name.normalize('NFC'),
        displayName: entry.name.normalize('NFC'),
        path: fullPath,
        ext,
        size: st.size,
        sizeFormatted: formatFileSize(st.size),
        mimeType: getMimeType(fullPath)
      });
    } else if (IMAGE_EXTENSIONS.has(ext)) {
      const st = statReadableFile(fullPath, entry.name);
      if (!st) continue;
      images.push({
        name: entry.name.normalize('NFC'),
        displayName: entry.name.normalize('NFC'),
        path: fullPath,
        ext,
        size: st.size,
        sizeFormatted: formatFileSize(st.size),
        mimeType: getMimeType(fullPath)
      });
    }
  }

  videos.sort((a, b) => naturalCompare(a.name, b.name));
  subtitles.sort((a, b) => naturalCompare(a.name, b.name));
  images.sort((a, b) => naturalCompare(a.name, b.name));

  return { videos, subtitles, images, otherSubdirs, latestMtimeMs };
}

/**
 * Checks whether a non-subtitle child directory contains any video files (used to distinguish
 * category folders containing movie subfolders from standalone movie folders).
 */
function directoryContainsVideo(dirPath, maxLookDepth = 2) {
  if (maxLookDepth <= 0) return false;
  let entries;
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch (_e) {
    return false;
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink() || shouldIgnoreEntry(entry.name)) continue;
    if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      if (VIDEO_EXTENSIONS.has(ext)) return true;
    } else if (entry.isDirectory()) {
      const lower = entry.name.normalize('NFC').toLowerCase();
      if (SUBTITLE_SUBDIR_NAMES.has(lower)) continue;
      if (directoryContainsVideo(path.join(dirPath, entry.name), maxLookDepth - 1)) return true;
    }
  }
  return false;
}

/**
 * Computes scan roots owned by OTHER auto-scan sections that sit strictly inside
 * this section's scan roots, preventing duplicate movie indexing across overlapping hierarchies
 * (e.g. H:\افلام as main movies root + H:\افلام\افلام عربي\2025 عربي as Arabic 2025 subsection).
 */
function computeExcludedSubRootKeys(db, sectionRow, myRoots) {
  const excluded = new Set();
  try {
    const others = db
      .prepare("SELECT id, scan_paths_json FROM sections WHERE id != ? AND auto_scan_enabled = 1 AND content_mode != 'manual'")
      .all(sectionRow.id);
    for (const other of others) {
      const otherPaths = parseScanPaths(other.scan_paths_json);
      for (const otherPath of otherPaths) {
        if (myRoots.some((root) => isStrictSubPath(otherPath, root))) {
          excluded.add(canonicalPathKey(otherPath));
        }
      }
    }
  } catch (_e) { /* ignore */ }
  return excluded;
}

/**
 * Syncs a single section's configured disk paths (Auto-Scan).
 * CRITICAL:
 * - Strictly READ-ONLY on disk: NEVER deletes, moves, or modifies any original file.
 * - Only manages DB rows where source_type = 'auto' (manual items are untouched).
 * - Deduplicates strictly by canonicalPathKey and skips child-section owned sub-roots.
 * - In `movies` sections, every movie folder is indexed as an independent `movie` item
 *   with extension-based recognition of videos, subtitles, and poster/ad images.
 */
function syncSection(db, sectionRow, options = {}) {
  const logger = options.logger || null;
  const startedAt = Date.now();
  const isMoviesSection = String(sectionRow.section_type || '').toLowerCase() === 'movies';

  const summary = {
    sectionId: sectionRow.id,
    sectionName: sectionRow.name,
    sectionType: sectionRow.section_type,
    moviesIndexed: 0,
    foldersIndexed: 0,
    filesIndexed: 0,
    subtitlesIndexed: 0,
    imagesIndexed: 0,
    addedCount: 0,
    updatedCount: 0,
    unchangedCount: 0,
    removedCount: 0,
    errors: [],
    errorDetails: []
  };

  function reportError(targetPath, errorCode, message) {
    summary.errors.push(message);
    summary.errorDetails.push({
      sectionId: sectionRow.id,
      sectionName: sectionRow.name,
      targetPath: String(targetPath || ''),
      errorCode: String(errorCode || 'SCAN_ERROR'),
      message: String(message || '')
    });
    const normalizedCode = String(errorCode || 'SCAN_ERROR');
    if (normalizedCode === 'DRIVE_OFFLINE') {
      if (logger && typeof logger.info === 'function') {
        logger.info(`DRIVE_OFFLINE [${sectionRow.name}]: ${message}`, {
          sectionId: sectionRow.id,
          targetPath,
          errorCode: normalizedCode
        });
      }
    } else if (logger && typeof logger.warn === 'function') {
      logger.warn(`SCAN_ERROR [${normalizedCode}] ${sectionRow.name}: ${message}`, {
        sectionId: sectionRow.id,
        targetPath,
        errorCode: normalizedCode
      });
    }
    recordScanError(db, {
      sectionId: sectionRow.id,
      sectionName: sectionRow.name,
      targetPath,
      errorCode,
      message
    });
  }

  if (sectionRow.content_mode === 'manual') {
    summary.skipped = true;
    summary.message = 'هذا القسم مضبوط على الوضع اليدوي فقط.';
    return summary;
  }

  const rawPaths = parseScanPaths(sectionRow.scan_paths_json);
  if (rawPaths.length === 0) {
    summary.skipped = true;
    summary.message = 'لا توجد مسارات فحص تلقائي مضافة لهذا القسم.';
    return summary;
  }

  const excludedSubRootKeys = computeExcludedSubRootKeys(db, sectionRow, rawPaths);
  if (Array.isArray(options.excludedSubRoots)) {
    for (const p of options.excludedSubRoots) {
      const k = canonicalPathKey(p);
      if (k) excludedSubRootKeys.add(k);
    }
  }

  const insertAutoItem = db.prepare(`
    INSERT INTO library_items (
      section_id, parent_item_id, source_type, item_type, title, custom_title, subtitle,
      description, article_body, full_path, path_norm, external_url, relative_path, raw_name,
      disk_poster_path, custom_poster_path, media_assets_json,
      selected_video_path, selected_subtitle_path, selected_poster_path,
      file_size, mime_type, extension,
      category, release_year, title_norm, search_text_norm,
      child_count, views, disk_mtime_ms, latest_activity_ms, first_seen_at, updated_at
    ) VALUES (
      @section_id, @parent_item_id, 'auto', @item_type, @title, '', @subtitle,
      '', '', @full_path, @path_norm, '', @relative_path, @raw_name,
      @disk_poster_path, '', @media_assets_json,
      @selected_video_path, @selected_subtitle_path, @selected_poster_path,
      @file_size, @mime_type, @extension,
      @category, @release_year, @title_norm, @search_text_norm,
      0, 0, @disk_mtime_ms, @latest_activity_ms, datetime('now'), datetime('now')
    )
  `);
  const updateAutoItem = db.prepare(`
    UPDATE library_items SET
      parent_item_id = @parent_item_id,
      item_type = @item_type,
      title = @title,
      subtitle = @subtitle,
      full_path = @full_path,
      path_norm = @path_norm,
      relative_path = @relative_path,
      raw_name = @raw_name,
      disk_poster_path = @disk_poster_path,
      media_assets_json = @media_assets_json,
      selected_video_path = @selected_video_path,
      selected_subtitle_path = @selected_subtitle_path,
      selected_poster_path = @selected_poster_path,
      file_size = @file_size,
      mime_type = @mime_type,
      extension = @extension,
      category = @category,
      release_year = @release_year,
      title_norm = @title_norm,
      search_text_norm = @search_text_norm,
      disk_mtime_ms = @disk_mtime_ms,
      updated_at = datetime('now')
    WHERE id = @id
  `);
  const updateStatsStmt = db.prepare(`
    UPDATE library_items SET child_count = @child_count, latest_activity_ms = @latest_activity_ms
    WHERE id = @id
  `);
  const delSearchTokensStmt = db.prepare('DELETE FROM search_tokens WHERE item_id = ?');
  const insSearchTokenStmt = db.prepare(
    'INSERT OR REPLACE INTO search_tokens (token, item_id, section_id, weight) VALUES (?, ?, ?, ?)'
  );

  // Build canonical + path_norm lookup maps to prevent any duplicate entries on Arabic/Windows/symbol-drifted re-scans
  const existingAutoRows = db
    .prepare("SELECT * FROM library_items WHERE section_id = ? AND source_type = 'auto' ORDER BY id ASC")
    .all(sectionRow.id);
  const existingByKey = new Map();
  const existingByPathNorm = new Map();
  const duplicateRowIds = [];
  for (const row of existingAutoRows) {
    const key = canonicalPathKey(row.full_path);
    const pNorm = row.path_norm || normalizePathNorm(row.full_path);
    if (!key) continue;
    if (existingByKey.has(key)) {
      duplicateRowIds.push(row.id);
    } else {
      existingByKey.set(key, row);
      if (pNorm && !existingByPathNorm.has(pNorm)) {
        existingByPathNorm.set(pNorm, row);
      }
    }
  }

  const seenKeys = new Set();
  const seenRowIds = new Set();
  const accessibleRoots = [];
  const offlineRoots = [];
  const lockedSkippedPaths = [];
  const forceFullScan = options.forceFullScan === true;
  const priorScanErrCount = Number(
    db.prepare('SELECT COUNT(*) AS c FROM scan_errors WHERE section_id = ?').get(sectionRow.id)?.c || 0
  );
  let dbMutated = false;
  let contentMutated = false;

  const isExistingUnchanged = (existing, payload) => {
    if (!existing || forceFullScan) return false;
    if (!existing.title_norm || !existing.search_text_norm) return false;
    if (String(existing.item_type || '') !== String(payload.item_type || '')) return false;
    if (Number(existing.parent_item_id || 0) !== Number(payload.parent_item_id || 0)) return false;
    if (Number(existing.disk_mtime_ms || 0) !== Number(payload.disk_mtime_ms || 0)) return false;
    if (Number(existing.file_size || 0) !== Number(payload.file_size || 0)) return false;
    if (String(existing.disk_poster_path || '') !== String(payload.disk_poster_path || '')) return false;
    if (String(existing.relative_path || '') !== String(payload.relative_path || '')) return false;
    if (String(existing.title || '') !== String(payload.title || '')) return false;
    if (String(existing.subtitle || '') !== String(payload.subtitle || '')) return false;
    if (String(existing.media_assets_json || '{}') !== String(payload.media_assets_json || '{}')) return false;
    if (String(existing.selected_video_path || '') !== String(payload.selected_video_path || '')) return false;
    if (String(existing.selected_subtitle_path || '') !== String(payload.selected_subtitle_path || '')) return false;
    if (String(existing.selected_poster_path || '') !== String(payload.selected_poster_path || '')) return false;
    return true;
  };

  const runTx = db.transaction(() => {
    if (priorScanErrCount > 0) {
      clearSectionScanErrors(db, sectionRow.id);
      dbMutated = true;
    }

    const delStmt = db.prepare('DELETE FROM library_items WHERE id = ?');
    for (const dupId of duplicateRowIds) {
      delStmt.run(dupId);
      summary.removedCount += 1;
      dbMutated = true;
      contentMutated = true;
    }

    function upsertAuto(payload) {
      const key = canonicalPathKey(payload.full_path);
      const pathNorm = normalizePathNorm(payload.full_path);
      if (seenKeys.has(key)) {
        const already = existingByKey.get(key) || (pathNorm ? existingByPathNorm.get(pathNorm) : null);
        return {
          id: already ? already.id : 0,
          activityMs: payload.disk_mtime_ms,
          duplicateSkipped: true,
          unchanged: true,
          prevChildCount: Number(already?.child_count || 0),
          prevLatestActivityMs: Number(already?.latest_activity_ms || 0)
        };
      }
      seenKeys.add(key);

      let existing = existingByKey.get(key);
      if (!existing && pathNorm) {
        const normMatch = existingByPathNorm.get(pathNorm);
        if (normMatch && !seenRowIds.has(normMatch.id)) {
          existing = normMatch;
        }
      }
      if (existing) seenRowIds.add(existing.id);

      if (existing && !payload.disk_poster_path && existing.disk_poster_path && fs.existsSync(existing.disk_poster_path)) {
        payload = { ...payload, disk_poster_path: existing.disk_poster_path };
      }
      const sameFullPath = existing && canonicalPathKey(existing.full_path) === key;
      const hasPathNorm = existing && String(existing.path_norm || '') === pathNorm;
      if (sameFullPath && hasPathNorm && isExistingUnchanged(existing, payload)) {
        summary.unchangedCount += 1;
        return {
          id: existing.id,
          activityMs: Math.max(payload.disk_mtime_ms, parseIsoMs(existing.first_seen_at)),
          duplicateSkipped: false,
          unchanged: true,
          prevChildCount: Number(existing.child_count || 0),
          prevLatestActivityMs: Number(existing.latest_activity_ms || 0)
        };
      }

      const searchFields = buildItemSearchFields({
        ...payload,
        custom_title: existing?.custom_title || '',
        description: existing?.description || '',
        category: existing?.category || payload.category || '',
        release_year: existing?.release_year || payload.release_year || null
      }, sectionRow);
      const enrichedPayload = {
        ...payload,
        path_norm: pathNorm,
        category: searchFields.category,
        release_year: searchFields.release_year,
        title_norm: searchFields.title_norm,
        search_text_norm: searchFields.search_text_norm
      };

      if (existing) {
        updateAutoItem.run({ ...enrichedPayload, id: existing.id });
        delSearchTokensStmt.run(existing.id);
        for (const [tok, w] of searchFields.tokenWeights.entries()) {
          insSearchTokenStmt.run(tok, existing.id, sectionRow.id, w);
        }
        existingByKey.set(key, { ...existing, ...enrichedPayload });
        if (pathNorm) existingByPathNorm.set(pathNorm, { ...existing, ...enrichedPayload });
        summary.updatedCount += 1;
        dbMutated = true;
        contentMutated = true;
        return {
          id: existing.id,
          activityMs: Math.max(payload.disk_mtime_ms, parseIsoMs(existing.first_seen_at)),
          duplicateSkipped: false,
          unchanged: false,
          prevChildCount: Number(existing.child_count || 0),
          prevLatestActivityMs: Number(existing.latest_activity_ms || 0)
        };
      }
      const insertedNowMs = Date.now();
      const insertedActivityMs = Math.max(Number(payload.disk_mtime_ms || 0), insertedNowMs);
      const res = insertAutoItem.run({ ...enrichedPayload, latest_activity_ms: insertedActivityMs });
      for (const [tok, w] of searchFields.tokenWeights.entries()) {
        insSearchTokenStmt.run(tok, res.lastInsertRowid, sectionRow.id, w);
      }
      const inserted = {
        id: res.lastInsertRowid,
        first_seen_at: new Date(insertedNowMs).toISOString(),
        full_path: payload.full_path,
        path_norm: pathNorm,
        selected_video_path: payload.selected_video_path,
        selected_subtitle_path: payload.selected_subtitle_path,
        selected_poster_path: payload.selected_poster_path,
        category: searchFields.category,
        release_year: searchFields.release_year,
        child_count: 0,
        latest_activity_ms: insertedActivityMs
      };
      seenRowIds.add(inserted.id);
      existingByKey.set(key, inserted);
      if (pathNorm) existingByPathNorm.set(pathNorm, inserted);
      summary.addedCount += 1;
      dbMutated = true;
      contentMutated = true;
      return {
        id: res.lastInsertRowid,
        activityMs: Math.max(payload.disk_mtime_ms, Date.now()),
        duplicateSkipped: false,
        unchanged: false,
        prevChildCount: -1,
        prevLatestActivityMs: -1
      };
    }

    function maybeUpdateStats(nodeInfo, nextChildCount, nextLatestMs) {
      if (!nodeInfo || !nodeInfo.id) return;
      if (
        nodeInfo.unchanged &&
        Number(nodeInfo.prevChildCount) === Number(nextChildCount) &&
        Number(nodeInfo.prevLatestActivityMs) === Number(nextLatestMs)
      ) {
        return;
      }
      updateStatsStmt.run({
        id: nodeInfo.id,
        child_count: nextChildCount,
        latest_activity_ms: nextLatestMs
      });
      dbMutated = true;
      contentMutated = true;
    }

    function buildMoviePayload({ fullPath, relPath, folderName, parentItemId, folderMtimeMs, inspection }) {
      const existing = existingByKey.get(canonicalPathKey(fullPath));

      // Preserve admin's explicit asset choices if those files still exist on disk
      const prevVideoKey = canonicalPathKey(existing?.selected_video_path || '');
      const prevSubKey = canonicalPathKey(existing?.selected_subtitle_path || '');
      const prevPosterKey = canonicalPathKey(existing?.selected_poster_path || '');

      const matchedVideo = prevVideoKey
        ? inspection.videos.find((v) => canonicalPathKey(v.path) === prevVideoKey)
        : null;
      const defaultVideo = matchedVideo || selectBestVideoFile(inspection.videos);

      const matchedSub = prevSubKey
        ? inspection.subtitles.find((s) => canonicalPathKey(s.path) === prevSubKey)
        : null;
      const defaultSubtitle = matchedSub || selectBestSubtitleFile(inspection.subtitles);

      const matchedPoster = prevPosterKey
        ? inspection.images.find((img) => canonicalPathKey(img.path) === prevPosterKey)
        : null;
      const defaultPoster = matchedPoster || selectBestPosterImage(inspection.images);

      const activeVideoPath = defaultVideo ? defaultVideo.path : '';
      const activeSubPath = defaultSubtitle ? defaultSubtitle.path : '';
      const activePosterPath = defaultPoster ? defaultPoster.path : '';

      const assetsBundle = {
        videos: inspection.videos.map((v) => ({
          ...v,
          isDefault: canonicalPathKey(v.path) === canonicalPathKey(activeVideoPath)
        })),
        subtitles: inspection.subtitles.map((s) => ({
          ...s,
          isDefault: canonicalPathKey(s.path) === canonicalPathKey(activeSubPath)
        })),
        images: inspection.images.map((img) => ({
          ...img,
          isDefault: canonicalPathKey(img.path) === canonicalPathKey(activePosterPath)
        }))
      };

      const subtitleParts = [];
      if (defaultVideo) {
        const extLabel = defaultVideo.ext.replace('.', '').toUpperCase();
        if (extLabel) subtitleParts.push(extLabel);
        if (defaultVideo.sizeFormatted) subtitleParts.push(defaultVideo.sizeFormatted);
      }
      if (inspection.videos.length > 1) subtitleParts.push(`${inspection.videos.length} فيديو`);
      if (inspection.subtitles.length > 0) {
        subtitleParts.push(inspection.subtitles.length === 1 ? 'مترجم' : `${inspection.subtitles.length} ترجمات`);
      }

      const effectiveMtime = Math.max(folderMtimeMs || 0, inspection.latestMtimeMs || 0);
      const movieTitle = String(folderName || '').normalize('NFC').trim();

      return {
        section_id: sectionRow.id,
        parent_item_id: parentItemId,
        item_type: 'movie',
        title: movieTitle || cleanDisplayTitle(folderName, true),
        subtitle: subtitleParts.join(' • ') || sectionRow.name,
        full_path: fullPath,
        relative_path: relPath,
        raw_name: folderName,
        disk_poster_path: activePosterPath,
        media_assets_json: JSON.stringify(assetsBundle),
        selected_video_path: activeVideoPath,
        selected_subtitle_path: activeSubPath,
        selected_poster_path: activePosterPath,
        file_size: defaultVideo ? defaultVideo.size : 0,
        mime_type: defaultVideo ? defaultVideo.mimeType : 'video/mp4',
        extension: defaultVideo ? defaultVideo.ext : '',
        disk_mtime_ms: effectiveMtime,
        latest_activity_ms: effectiveMtime
      };
    }

    function scanDir(dirPath, parentItemId, depth, relPrefix) {
      if (depth > MAX_SCAN_DEPTH) return { childCount: 0, latestActivityMs: 0 };

      let entries;
      try {
        entries = fs.readdirSync(dirPath, { withFileTypes: true });
      } catch (err) {
        reportError(dirPath, err.code || 'DIR_UNREADABLE', `تعذر قراءة المجلد ${dirPath}: ${err.message}`);
        return { childCount: 0, latestActivityMs: 0 };
      }

      // Detect sidecar images for non-movie files (video.mp4 -> video.jpg)
      const sidecarImages = new Map();
      for (const e of entries) {
        if (!e.isFile()) continue;
        const lower = e.name.normalize('NFC').toLowerCase();
        const ext = path.extname(lower);
        if (IMAGE_EXTENSIONS.has(ext) && !FOLDER_POSTER_SET.has(lower)) {
          const base = lower.slice(0, -ext.length);
          if (!sidecarImages.has(base)) sidecarImages.set(base, normalizeDiskPath(path.join(dirPath, e.name)));
        }
      }

      let childCount = 0;
      let maxActivityMs = 0;

      // 1. Subfolders (Movie folders or nested category folders)
      for (const entry of entries) {
        if (entry.isSymbolicLink() || shouldIgnoreEntry(entry.name)) continue;
        if (!entry.isDirectory()) continue;

        const fullPath = normalizeDiskPath(path.join(dirPath, entry.name));
        const fullKey = canonicalPathKey(fullPath);

        // Skip subfolders owned by a dedicated more-specific section (prevents duplicates!)
        if (excludedSubRootKeys.has(fullKey)) {
          continue;
        }

        const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;

        let subEntries;
        try {
          subEntries = fs.readdirSync(fullPath, { withFileTypes: true });
        } catch (err) {
          reportError(fullPath, err.code || 'DIR_UNREADABLE', `تعذر قراءة المجلد الفرعي ${fullPath}: ${err.message}`);
          continue;
        }

        let mtimeMs = Date.now();
        try {
          mtimeMs = Math.round(fs.statSync(fullPath).mtimeMs || 0);
        } catch (err) {
          reportError(fullPath, err.code || 'STAT_ERROR', `تعذر قراءة خصائص المجلد ${fullPath}: ${err.message}`);
        }

        // Phase 5 Movie Folder Detection:
        // In movies sections, any folder containing video files (and not acting as a parent container of nested movie folders)
        // is indexed as a single independent Movie item with all its videos, subtitles, and images.
        if (isMoviesSection) {
          const inspection = inspectMovieDirectory(fullPath, subEntries, reportError);
          const hasChildMovieFolders = inspection.otherSubdirs.some((sub) =>
            directoryContainsVideo(path.join(fullPath, sub.name), 2)
          );

          if (inspection.videos.length > 0 && !hasChildMovieFolders) {
            const payload = buildMoviePayload({
              fullPath,
              relPath,
              folderName: entry.name,
              parentItemId,
              folderMtimeMs: mtimeMs,
              inspection
            });
            const nodeInfo = upsertAuto(payload);
            if (!nodeInfo.duplicateSkipped) {
              maybeUpdateStats(nodeInfo, inspection.videos.length, nodeInfo.activityMs);
              summary.moviesIndexed += 1;
              summary.filesIndexed += inspection.videos.length;
              summary.subtitlesIndexed += inspection.subtitles.length;
              summary.imagesIndexed += inspection.images.length;
              childCount += 1;
              if (nodeInfo.activityMs > maxActivityMs) maxActivityMs = nodeInfo.activityMs;
            }
            continue;
          }
        }

        // Standard Category / Subfolder node (e.g. افلام عربي -> 2025 عربي, or Series Seasons)
        const folderPoster = findFolderPosterFile(subEntries, fullPath);
        const cleanName = isMoviesSection
          ? entry.name.normalize('NFC').trim()
          : cleanDisplayTitle(entry.name, true);

        const nodeInfo = upsertAuto({
          section_id: sectionRow.id,
          parent_item_id: parentItemId,
          item_type: 'folder',
          title: cleanName,
          subtitle: sectionRow.name,
          full_path: fullPath,
          relative_path: relPath,
          raw_name: entry.name,
          disk_poster_path: folderPoster,
          media_assets_json: '{}',
          selected_video_path: '',
          selected_subtitle_path: '',
          selected_poster_path: '',
          file_size: 0,
          mime_type: 'inode/directory',
          extension: '',
          disk_mtime_ms: mtimeMs,
          latest_activity_ms: mtimeMs
        });

        summary.foldersIndexed += 1;
        childCount += 1;

        const subStats = scanDir(fullPath, nodeInfo.id, depth + 1, relPath);
        const latestMs = Math.max(nodeInfo.activityMs, subStats.latestActivityMs);
        maybeUpdateStats(nodeInfo, subStats.childCount, latestMs);
        if (latestMs > maxActivityMs) maxActivityMs = latestMs;
      }

      // 2. Direct standalone files inside this directory
      for (const entry of entries) {
        if (!entry.isFile() || entry.isSymbolicLink() || shouldIgnoreEntry(entry.name)) continue;
        const lowerName = entry.name.normalize('NFC').toLowerCase();
        if (FOLDER_POSTER_SET.has(lowerName)) continue;

        const ext = path.extname(lowerName);
        if (IGNORED_EXTENSIONS.has(ext)) continue;

        const itemType = classifyFileExtension(ext);
        // Standalone subtitles and images inside non-movie folders are helper assets, not cards
        if (!itemType || itemType === 'subtitle' || itemType === 'image') continue;

        const baseLower = lowerName.slice(0, -ext.length);
        const sidecarPoster = sidecarImages.get(baseLower) || '';
        const fullPath = normalizeDiskPath(path.join(dirPath, entry.name));
        const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;

        let fileSize = 0;
        let mtimeMs = Date.now();
        try {
          fs.accessSync(fullPath, fs.constants.R_OK);
          const st = fs.statSync(fullPath);
          fileSize = Number(st.size || 0);
          mtimeMs = Math.round(st.mtimeMs || 0);
        } catch (err) {
          reportError(fullPath, err.code || 'FILE_UNREADABLE', `تعذر قراءة الملف ${fullPath}: ${err.message}`);
          continue;
        }

        const cleanName = cleanDisplayTitle(entry.name, false);
        const sizeLabel = formatFileSize(fileSize);
        const extUpper = ext.replace('.', '').toUpperCase();
        const subtitle = sizeLabel ? `${extUpper} • ${sizeLabel}` : extUpper;

        const nodeInfo = upsertAuto({
          section_id: sectionRow.id,
          parent_item_id: parentItemId,
          item_type: itemType,
          title: cleanName,
          subtitle,
          full_path: fullPath,
          relative_path: relPath,
          raw_name: entry.name,
          disk_poster_path: sidecarPoster,
          media_assets_json: '{}',
          selected_video_path: '',
          selected_subtitle_path: '',
          selected_poster_path: '',
          file_size: fileSize,
          mime_type: getMimeType(fullPath),
          extension: ext,
          disk_mtime_ms: mtimeMs,
          latest_activity_ms: mtimeMs
        });

        if (!nodeInfo.duplicateSkipped) {
          maybeUpdateStats(nodeInfo, 0, nodeInfo.activityMs);
          summary.filesIndexed += 1;
          childCount += 1;
          if (nodeInfo.activityMs > maxActivityMs) maxActivityMs = nodeInfo.activityMs;
        }
      }

      return { childCount, latestActivityMs: maxActivityMs };
    }

    let updatedScanPaths = null;
    for (let rawIdx = 0; rawIdx < rawPaths.length; rawIdx++) {
      const rawPath = rawPaths[rawIdx];
      let normalized = normalizeDiskPath(rawPath);
      if (!normalized || isBlockedSystemPath(normalized) || !isWithinAllowedEnvRoots(normalized)) {
        reportError(rawPath, 'PATH_BLOCKED', `مسار محظور أو غير صالح: ${rawPath}`);
        continue;
      }
      if (!fs.existsSync(normalized)) {
        const healedPath = resolveExistingDiskPathFuzzy(normalized, { requireDir: true });
        if (healedPath) {
          if (!updatedScanPaths) updatedScanPaths = rawPaths.slice();
          updatedScanPaths[rawIdx] = healedPath;
          try {
            db.prepare('UPDATE library_paths SET disk_path = ? WHERE section_id = ? AND disk_path = ?')
              .run(healedPath, sectionRow.id, normalized);
          } catch (_lpUpdErr) { /* non-fatal */ }
          normalized = healedPath;
          summary.relinkedPathsCount = (summary.relinkedPathsCount || 0) + 1;
          dbMutated = true;
        } else {
          offlineRoots.push(normalized);
          reportError(
            normalized,
            'DRIVE_OFFLINE',
            `القرص أو المسار غير متصل حالياً (تم الاحتفاظ بالفهرس السابق دون حذف): ${rawPath}`
          );
          continue;
        }
      }
      let st;
      try {
        fs.accessSync(normalized, fs.constants.R_OK);
        st = fs.statSync(normalized);
      } catch (err) {
        offlineRoots.push(normalized);
        reportError(normalized, err.code || 'ROOT_UNREADABLE', `تعذر الوصول إلى المسار ${rawPath}: ${err.message}`);
        continue;
      }
      if (!st.isDirectory()) {
        reportError(normalized, 'NOT_A_DIRECTORY', `المسار ليس مجلداً: ${rawPath}`);
        continue;
      }

      const lockRes = tryAcquirePathScanLock(normalized, `section:${sectionRow.id}`);
      if (!lockRes.acquired) {
        lockedSkippedPaths.push(normalized);
        continue;
      }
      try {
        accessibleRoots.push(normalized);
        scanDir(normalized, null, 0, '');
      } finally {
        releasePathScanLock(lockRes.key);
      }
    }

    if (updatedScanPaths) {
      try {
        const nextScanJson = JSON.stringify(updatedScanPaths);
        db.prepare("UPDATE sections SET scan_paths_json = ?, updated_at = datetime('now') WHERE id = ?")
          .run(nextScanJson, sectionRow.id);
        sectionRow.scan_paths_json = nextScanJson;
      } catch (_secUpdErr) { /* non-fatal */ }
    }

    // Prune ONLY auto-scanned items from currently accessible roots;
    // NEVER touch manual items AND NEVER wipe items whose external drive (e.g. H:\) is offline or locked!
    if (accessibleRoots.length > 0 && lockedSkippedPaths.length === 0) {
      const currentAuto = db
        .prepare("SELECT id, full_path FROM library_items WHERE section_id = ? AND source_type = 'auto'")
        .all(sectionRow.id);
      for (const row of currentAuto) {
        if (seenRowIds.has(row.id)) continue;
        const key = canonicalPathKey(row.full_path);
        if (seenKeys.has(key)) continue;
        const belongsToOffline = offlineRoots.some((r) => isPathInsideRoot(row.full_path, r));
        if (belongsToOffline) continue;
        delStmt.run(row.id);
        summary.removedCount += 1;
        dbMutated = true;
        contentMutated = true;
      }
    }

    if (contentMutated || !sectionRow.last_sync_at || forceFullScan) {
      db.prepare("UPDATE sections SET last_sync_at = datetime('now'), updated_at = datetime('now') WHERE id = ?")
        .run(sectionRow.id);
      dbMutated = true;
    }
  });

  const prevSuppress = Boolean(db._suppressPersist);
  db._suppressPersist = true;
  try {
    runTx();
  } finally {
    db._suppressPersist = prevSuppress;
  }
  if (!options.deferPersist && dbMutated && typeof db.persist === 'function') {
    db.persist();
  }

  summary.changed = contentMutated;
  summary.accessibleRoots = accessibleRoots;
  summary.offlineRoots = offlineRoots;
  summary.lockedSkippedPaths = lockedSkippedPaths;
  summary.durationMs = Date.now() - startedAt;
  return summary;
}

function syncAllAutoSections(db, options = {}) {
  const startedAt = Date.now();
  const sections = db
    .prepare("SELECT * FROM sections WHERE auto_scan_enabled = 1 AND content_mode != 'manual' ORDER BY sort_order ASC, id ASC")
    .all();

  const aggregate = {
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
    changed: false,
    errors: [],
    errorDetails: [],
    finishedAt: new Date().toISOString()
  };

  for (const sec of sections) {
    const paths = parseScanPaths(sec.scan_paths_json);
    if (paths.length === 0) continue;
    const res = syncSection(db, sec, { ...options, deferPersist: true });
    if (!res.skipped) {
      aggregate.sectionsSynced += 1;
      aggregate.moviesIndexed += res.moviesIndexed || 0;
      aggregate.foldersIndexed += res.foldersIndexed || 0;
      aggregate.filesIndexed += res.filesIndexed || 0;
      aggregate.subtitlesIndexed += res.subtitlesIndexed || 0;
      aggregate.imagesIndexed += res.imagesIndexed || 0;
      aggregate.addedCount += res.addedCount || 0;
      aggregate.updatedCount += res.updatedCount || 0;
      aggregate.unchangedCount += res.unchangedCount || 0;
      aggregate.removedCount += res.removedCount || 0;
      if (res.changed) aggregate.changed = true;
      if (res.errors.length) aggregate.errors.push(...res.errors);
      if (res.errorDetails && res.errorDetails.length) aggregate.errorDetails.push(...res.errorDetails);
    }
  }

  if (aggregate.changed && typeof db.persist === 'function') {
    db.persist();
  }

  aggregate.durationMs = Date.now() - startedAt;
  aggregate.finishedAt = new Date().toISOString();
  return aggregate;
}

async function syncAllAutoSectionsAsync(db, options = {}) {
  const startedAt = Date.now();
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : () => {};
  const shouldAbort = typeof options.shouldAbort === 'function' ? options.shouldAbort : () => false;
  const sections = db
    .prepare("SELECT * FROM sections WHERE auto_scan_enabled = 1 AND content_mode != 'manual' ORDER BY sort_order ASC, id ASC")
    .all()
    .filter((sec) => parseScanPaths(sec.scan_paths_json).length > 0);

  const totalSections = sections.length;
  const aggregate = {
    sectionsSynced: 0,
    totalSections,
    moviesIndexed: 0,
    foldersIndexed: 0,
    filesIndexed: 0,
    subtitlesIndexed: 0,
    imagesIndexed: 0,
    addedCount: 0,
    updatedCount: 0,
    unchangedCount: 0,
    removedCount: 0,
    changed: false,
    errors: [],
    errorDetails: [],
    finishedAt: new Date().toISOString()
  };

  onProgress({
    stage: 'scanning',
    percent: totalSections === 0 ? 90 : 8,
    processedSections: 0,
    totalSections,
    currentSection: '',
    message: totalSections === 0 ? 'لا توجد أقسام مفعلة للفحص التلقائي.' : `جاري فحص المكتبة (0 / ${totalSections})...`,
    ...aggregate
  });
  await new Promise((resolve) => setImmediate(resolve));

  for (let i = 0; i < totalSections; i++) {
    if (shouldAbort()) break;
    const sec = sections[i];
    const startPct = 8 + Math.round((i / Math.max(1, totalSections)) * 82);
    onProgress({
      stage: 'scanning',
      percent: Math.min(90, startPct),
      processedSections: i,
      totalSections,
      currentSection: sec.name,
      message: `جاري فحص القسم «${sec.name}» (${i + 1} / ${totalSections})...`,
      ...aggregate
    });
    await new Promise((resolve) => setImmediate(resolve));

    const res = syncSection(db, sec, { ...options, deferPersist: true });
    if (!res.skipped) {
      aggregate.sectionsSynced += 1;
      aggregate.moviesIndexed += res.moviesIndexed || 0;
      aggregate.foldersIndexed += res.foldersIndexed || 0;
      aggregate.filesIndexed += res.filesIndexed || 0;
      aggregate.subtitlesIndexed += res.subtitlesIndexed || 0;
      aggregate.imagesIndexed += res.imagesIndexed || 0;
      aggregate.addedCount += res.addedCount || 0;
      aggregate.updatedCount += res.updatedCount || 0;
      aggregate.unchangedCount += res.unchangedCount || 0;
      aggregate.removedCount += res.removedCount || 0;
      if (res.changed) aggregate.changed = true;
      if (res.errors.length) aggregate.errors.push(...res.errors);
      if (res.errorDetails && res.errorDetails.length) aggregate.errorDetails.push(...res.errorDetails);
    }

    const donePct = 8 + Math.round(((i + 1) / Math.max(1, totalSections)) * 82);
    onProgress({
      stage: 'scanning',
      percent: Math.min(92, donePct),
      processedSections: i + 1,
      totalSections,
      currentSection: sec.name,
      message: `تم فحص «${sec.name}» (${i + 1} / ${totalSections}) — جديد: ${aggregate.addedCount}، محدّث: ${aggregate.updatedCount}، مطابق: ${aggregate.unchangedCount}`,
      ...aggregate
    });
    await new Promise((resolve) => setImmediate(resolve));
  }

  if (aggregate.changed && typeof db.persist === 'function') {
    db.persist();
  }

  aggregate.durationMs = Date.now() - startedAt;
  aggregate.finishedAt = new Date().toISOString();
  return aggregate;
}

const FOLDER_GENERIC_NOISE_TOKENS = new Set([
  'افلام', 'فيلم', 'مسلسلات', 'مسلسل', 'قسم', 'مجلد', 'قائمه', 'مكتبه',
  'movies', 'movie', 'films', 'film', 'series', 'shows', 'tv', 'folder', 'section'
]);

/**
 * Normalizes a folder/file name for resilient Arabic + Unicode + punctuation matching
 * when database paths and live disk entries differ slightly (NFC/NFD, spaces, Arabic variants).
 */
function normalizeFolderMatchKey(name) {
  return String(name || '')
    .normalize('NFC')
    .trim()
    .replace(/[\u200B-\u200F\u202A-\u202E\uFEFF]/g, '')
    .replace(/[\u064B-\u065F\u0670\u0640]/g, '')
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06F0))
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

/**
 * Symbol-stripped folder key: removes decorative/special symbols such as `@`, `#`, `!`,
 * `$`, `%`, `*`, `_`, `-`, `.`, brackets, etc. so `"2026 هندي@"` matches `"2026 هندي"`
 * and `"Itlu_Me_Yedhava_[2025]@"` matches `"Itlu Me Yedhava (2025)"`.
 */
function normalizeFolderLooseKey(name) {
  return normalizeFolderMatchKey(name)
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractFolderCoreTokens(name, stripGenericNoise = false) {
  const loose = normalizeFolderLooseKey(name);
  if (!loose) return [];
  const rawTokens = loose.split(' ').filter(Boolean);
  if (!stripGenericNoise) return rawTokens;
  const filtered = rawTokens.filter((t) => !FOLDER_GENERIC_NOISE_TOKENS.has(t));
  return filtered.length > 0 ? filtered : rawTokens;
}

function areTokenSetsEquivalent(aTokens, bTokens) {
  if (!aTokens.length || !bTokens.length) return false;
  const aNums = aTokens.filter((t) => /^\d+$/.test(t)).sort().join(',');
  const bNums = bTokens.filter((t) => /^\d+$/.test(t)).sort().join(',');
  if (aNums !== bNums) return false;
  const aSet = new Set(aTokens);
  const bSet = new Set(bTokens);
  if (aSet.size !== bSet.size) return false;
  for (const t of aSet) {
    if (!bSet.has(t)) return false;
  }
  return true;
}

/**
 * Matches an expected directory child name against real entries in `parentDir`.
 * Multi-tier matching (strictest first):
 * 1. Exact path / NFC case-insensitive match
 * 2. Arabic + diacritic + space normalized match
 * 3. Symbol-stripped match (e.g. `"2026 هندي"` <-> `"2026 هندي@"`)
 * 4. Order-independent token-set match with strict digit/year equality (e.g. `"أفلام هندي 2026"` <-> `"2026 هندي@"`)
 */
function matchDirEntryName(parentDir, expectedName, requireDir = true) {
  const normParent = normalizeDiskPath(parentDir);
  const rawExpected = String(expectedName || '').trim();
  if (!normParent || !rawExpected) return '';

  // Tier 0: direct exact join
  try {
    const direct = path.join(normParent, rawExpected);
    if (fs.existsSync(direct)) {
      const st = fs.statSync(direct);
      if (!requireDir || st.isDirectory()) return direct;
    }
  } catch (_e) { /* continue to readdir match */ }

  let entries;
  try {
    entries = fs.readdirSync(normParent, { withFileTypes: true });
  } catch (_e) {
    return '';
  }

  const targetNfc = rawExpected.normalize('NFC').toLowerCase();
  const targetKey = normalizeFolderMatchKey(rawExpected);
  const targetLoose = normalizeFolderLooseKey(rawExpected);
  const targetTokens = extractFolderCoreTokens(rawExpected, false);
  const targetCoreTokens = extractFolderCoreTokens(rawExpected, true);

  let tier2NormMatch = '';
  let tier3LooseMatch = '';
  let tier4TokenMatch = '';
  let tier5CoreTokenMatch = '';

  for (const entry of entries) {
    if (entry.isSymbolicLink() || shouldIgnoreEntry(entry.name)) continue;
    if (requireDir && !entry.isDirectory()) continue;
    const entryNfc = String(entry.name || '').normalize('NFC').toLowerCase();
    if (entryNfc === targetNfc) {
      return path.join(normParent, entry.name);
    }
    if (!tier2NormMatch && targetKey && normalizeFolderMatchKey(entry.name) === targetKey) {
      tier2NormMatch = path.join(normParent, entry.name);
      continue;
    }
    const entryLoose = normalizeFolderLooseKey(entry.name);
    if (!tier3LooseMatch && targetLoose && entryLoose === targetLoose) {
      tier3LooseMatch = path.join(normParent, entry.name);
      continue;
    }
    if (!tier4TokenMatch && targetTokens.length >= 2) {
      const entryTokens = extractFolderCoreTokens(entry.name, false);
      if (areTokenSetsEquivalent(targetTokens, entryTokens)) {
        tier4TokenMatch = path.join(normParent, entry.name);
        continue;
      }
    }
    if (!tier5CoreTokenMatch && targetCoreTokens.length >= 1) {
      const entryCoreTokens = extractFolderCoreTokens(entry.name, true);
      if (areTokenSetsEquivalent(targetCoreTokens, entryCoreTokens)) {
        tier5CoreTokenMatch = path.join(normParent, entry.name);
      }
    }
  }
  return tier2NormMatch || tier3LooseMatch || tier4TokenMatch || tier5CoreTokenMatch || '';
}

function isReadableExistingDir(dirPath) {
  const norm = normalizeDiskPath(dirPath);
  if (!norm || isBlockedSystemPath(norm) || !isWithinAllowedEnvRoots(norm)) return '';
  try {
    if (fs.existsSync(norm) && fs.statSync(norm).isDirectory()) return norm;
  } catch (_e) { /* ignore */ }
  return '';
}

/**
 * Multi-level path healer: given a stored disk path whose leaf OR intermediate folder name
 * drifted on disk (e.g. `.../افلام هندي/2026 هندي/Itlu Me Yedhava (2025)` while disk has
 * `.../افلام هندي/2026 هندي@/Itlu Me Yedhava (2025)`), walks up until an existing ancestor
 * directory is found (max 6 levels) and resolves each missing segment downward via `matchDirEntryName`.
 */
function resolveExistingDiskPathFuzzy(rawPath, options = {}) {
  const requireDir = options.requireDir !== false;
  const maxAscend = Math.max(1, Math.min(8, Number(options.maxAscend || 6)));
  const norm = normalizeDiskPath(rawPath);
  if (!norm || isBlockedSystemPath(norm) || !isWithinAllowedEnvRoots(norm)) return '';

  try {
    if (fs.existsSync(norm)) {
      const st = fs.statSync(norm);
      if (!requireDir || st.isDirectory()) return norm;
    }
  } catch (_e) { /* continue to fuzzy resolution */ }

  const pendingSegments = [];
  let cursor = norm;
  let existingAnchor = '';
  for (let step = 0; step < maxAscend; step++) {
    const parent = path.dirname(cursor);
    const base = path.basename(cursor);
    if (!base || !parent || parent === cursor) break;
    pendingSegments.unshift(base);
    cursor = parent;
    const verified = isReadableExistingDir(cursor);
    if (verified) {
      existingAnchor = verified;
      break;
    }
  }
  if (!existingAnchor || pendingSegments.length === 0) return '';

  let resolved = existingAnchor;
  for (let i = 0; i < pendingSegments.length; i++) {
    const isLast = i === pendingSegments.length - 1;
    const needDir = isLast ? requireDir : true;
    const matched = matchDirEntryName(resolved, pendingSegments[i], needDir);
    if (!matched) return '';
    const normMatched = normalizeDiskPath(matched);
    if (!normMatched || isBlockedSystemPath(normMatched) || !isWithinAllowedEnvRoots(normMatched)) return '';
    resolved = normMatched;
  }

  try {
    if (fs.existsSync(resolved)) {
      const st = fs.statSync(resolved);
      if (!requireDir || st.isDirectory()) return resolved;
    }
  } catch (_e) { /* ignore */ }
  return '';
}

function collectSectionCandidateRoots(db, sectionRow) {
  const roots = [];
  const seen = new Set();
  const pushRoot = (raw) => {
    const norm = isReadableExistingDir(raw) || resolveExistingDiskPathFuzzy(raw, { requireDir: true });
    if (!norm) return;
    const key = canonicalPathKey(norm);
    if (!key || seen.has(key)) return;
    seen.add(key);
    roots.push(norm);
  };

  let cur = sectionRow;
  const visitedSecIds = new Set();
  let depth = 0;
  while (cur && depth < 6 && !visitedSecIds.has(Number(cur.id))) {
    visitedSecIds.add(Number(cur.id));
    for (const p of parseScanPaths(cur.scan_paths_json)) {
      pushRoot(p);
    }
    if (cur.parent_id) {
      cur = db.prepare('SELECT * FROM sections WHERE id = ?').get(cur.parent_id);
    } else {
      cur = null;
    }
    depth += 1;
  }
  return roots;
}

/**
 * Resolves the real on-disk directory for a sub-section even if its own `scan_paths_json`
 * is empty or drifted on disk with symbols/spacing (e.g. `"2026 هندي"` / `"أفلام هندي 2026"` -> `"2026 هندي@"`).
 */
function resolveSubSectionDiskFolder(db, sectionRow) {
  if (!sectionRow) return '';
  for (const p of parseScanPaths(sectionRow.scan_paths_json)) {
    const healed = resolveExistingDiskPathFuzzy(p, { requireDir: true });
    if (healed) return healed;
  }

  if (!sectionRow.parent_id || !sectionRow.name) return '';
  const ancestorChain = [];
  let cur = sectionRow;
  const visited = new Set();
  while (cur && ancestorChain.length < 5 && !visited.has(Number(cur.id))) {
    visited.add(Number(cur.id));
    ancestorChain.unshift(cur);
    cur = cur.parent_id ? db.prepare('SELECT * FROM sections WHERE id = ?').get(cur.parent_id) : null;
  }

  for (let i = ancestorChain.length - 2; i >= 0; i--) {
    const anc = ancestorChain[i];
    const ancPaths = parseScanPaths(anc.scan_paths_json);
    const segments = ancestorChain.slice(i + 1).map((s) => String(s.name || '').trim()).filter(Boolean);
    if (segments.length === 0) continue;
    for (const root of ancPaths) {
      let currentDir = resolveExistingDiskPathFuzzy(root, { requireDir: true });
      if (!currentDir) continue;
      for (const seg of segments) {
        currentDir = isReadableExistingDir(matchDirEntryName(currentDir, seg, true));
        if (!currentDir) break;
      }
      if (currentDir) return currentDir;
    }
  }

  // Fallback: check direct child of any ancestor root matching the leaf section's name (handles "أفلام هندي 2026" -> "2026 هندي@")
  const leafName = String(sectionRow.name || '').trim();
  if (leafName) {
    for (const root of collectSectionCandidateRoots(db, sectionRow)) {
      const directChild = isReadableExistingDir(matchDirEntryName(root, leafName, true));
      if (directChild) return directChild;
      // Also probe 1 level down inside ancestor root (e.g. H:\افلام -> افلام هندي -> 2026 هندي@)
      try {
        const subEntries = fs.readdirSync(root, { withFileTypes: true });
        for (const se of subEntries) {
          if (!se.isDirectory() || se.isSymbolicLink() || shouldIgnoreEntry(se.name)) continue;
          const nestedMatch = isReadableExistingDir(matchDirEntryName(path.join(root, se.name), leafName, true));
          if (nestedMatch) return nestedMatch;
        }
      } catch (_e) { /* non-fatal */ }
    }
  }
  return '';
}

/**
 * Resolves the real on-disk directory for a `library_items` folder/movie record.
 * Handles:
 * - Direct existing `full_path`
 * - Multi-level ancestor/leaf symbol & Unicode drift (e.g. `2026 هندي` -> `2026 هندي@`)
 * - Reconstructing from parent folder `full_path` + `raw_name`/`title`
 * - Reconstructing from section (or parent section) `scan_paths_json` + `relative_path` or ancestor chain
 * If a valid folder is resolved at a refreshed path, persists the updated `full_path`.
 */
function resolveDiskFolderForItem(db, sectionRow, folderItem) {
  if (!folderItem) return '';

  const persistIfMoved = (resolved) => {
    const valid = isReadableExistingDir(resolved);
    if (!valid) return '';
    if (canonicalPathKey(valid) !== canonicalPathKey(folderItem.full_path || '')) {
      try {
        db.prepare("UPDATE library_items SET full_path = ?, updated_at = datetime('now') WHERE id = ?")
          .run(valid, folderItem.id);
      } catch (_e) { /* non-fatal */ }
    }
    return valid;
  };

  // 1. Direct full_path check + multi-level fuzzy path healing (handles `2026 هندي` -> `2026 هندي@` in any ancestor segment!)
  if (folderItem.full_path) {
    const direct = isReadableExistingDir(folderItem.full_path);
    if (direct) return direct;

    const fuzzyFull = resolveExistingDiskPathFuzzy(folderItem.full_path, { requireDir: true });
    if (fuzzyFull) return persistIfMoved(fuzzyFull);
  }

  // 2. Walk ancestor item chain (for arbitrarily nested subfolders)
  const itemChain = [];
  let curItem = folderItem;
  const seenItemIds = new Set();
  while (curItem && itemChain.length < 10 && !seenItemIds.has(Number(curItem.id))) {
    seenItemIds.add(Number(curItem.id));
    itemChain.unshift(curItem);
    if (curItem.parent_item_id) {
      curItem = db.prepare('SELECT * FROM library_items WHERE id = ?').get(curItem.parent_item_id);
    } else {
      curItem = null;
    }
  }

  const folderNameCandidates = (item) => {
    const list = [];
    const push = (v) => {
      const s = String(v || '').trim();
      if (s && !list.includes(s)) list.push(s);
    };
    push(item.raw_name);
    if (item.full_path) push(path.basename(String(item.full_path).replace(/[\\/]+$/, '')));
    if (item.relative_path) {
      const parts = String(item.relative_path).split(/[\\/]+/).filter(Boolean);
      if (parts.length) push(parts[parts.length - 1]);
    }
    push(item.title);
    push(item.custom_title);
    return list;
  };

  // 2a. Try stepping down from the deepest ancestor whose `full_path` exists (or fuzzy-heals) on disk
  for (let i = itemChain.length - 2; i >= 0; i--) {
    const ancDir = resolveExistingDiskPathFuzzy(itemChain[i].full_path, { requireDir: true });
    if (!ancDir) continue;
    let curDir = ancDir;
    for (let j = i + 1; j < itemChain.length; j++) {
      let nextDir = '';
      for (const cand of folderNameCandidates(itemChain[j])) {
        nextDir = isReadableExistingDir(matchDirEntryName(curDir, cand, true));
        if (nextDir) break;
      }
      curDir = nextDir;
      if (!curDir) break;
    }
    if (curDir) return persistIfMoved(curDir);
  }

  // 3. Try resolving from section & ancestor-section scan paths via relative_path or ancestor names
  const candidateRoots = [];
  const subSecDir = resolveSubSectionDiskFolder(db, sectionRow);
  if (subSecDir) candidateRoots.push(subSecDir);
  for (const r of collectSectionCandidateRoots(db, sectionRow)) {
    if (!candidateRoots.some((c) => canonicalPathKey(c) === canonicalPathKey(r))) {
      candidateRoots.push(r);
    }
  }

  const relSegments = String(folderItem.relative_path || '')
    .split(/[\\/]+/)
    .map((s) => s.trim())
    .filter(Boolean);

  for (const root of candidateRoots) {
    // 3a. Segment-by-segment using relative_path
    if (relSegments.length > 0) {
      let curDir = root;
      for (const seg of relSegments) {
        curDir = isReadableExistingDir(matchDirEntryName(curDir, seg, true));
        if (!curDir) break;
      }
      if (curDir) return persistIfMoved(curDir);
    }

    // 3b. Segment-by-segment using itemChain names
    let curDir = root;
    for (const node of itemChain) {
      let nextDir = '';
      for (const cand of folderNameCandidates(node)) {
        nextDir = isReadableExistingDir(matchDirEntryName(curDir, cand, true));
        if (nextDir) break;
      }
      curDir = nextDir;
      if (!curDir) break;
    }
    if (curDir) return persistIfMoved(curDir);

    // 3c. Direct child of root (handles flat sub-section roots like "2026 هندي@" -> "Itlu Me Yedhava (2025)")
    for (const cand of folderNameCandidates(folderItem)) {
      const matched = isReadableExistingDir(matchDirEntryName(root, cand, true));
      if (matched) return persistIfMoved(matched);
    }

    // 3d. 1-level nested under root (e.g. parent root "أفلام هندي" -> "2026 هندي@" -> "Itlu Me Yedhava (2025)")
    try {
      const rootSubs = fs.readdirSync(root, { withFileTypes: true });
      for (const rs of rootSubs) {
        if (!rs.isDirectory() || rs.isSymbolicLink() || shouldIgnoreEntry(rs.name)) continue;
        const subPath = path.join(root, rs.name);
        for (const cand of folderNameCandidates(folderItem)) {
          const matched = isReadableExistingDir(matchDirEntryName(subPath, cand, true));
          if (matched) return persistIfMoved(matched);
        }
      }
    } catch (_e) { /* non-fatal */ }
  }

  return '';
}

/**
 * Surgical, low-latency on-demand sync for a SINGLE folder item (e.g. "Kara (2026)" inside "2026 هندي").
 * Unlike full `syncSection()`, this NEVER traverses sibling folders or stalls on large HDD roots:
 * 1. Resolves the folder's real path on disk (even after ZIP restore / path normalization drift).
 * 2. Re-links any existing orphaned DB rows whose direct parent path matches this folder.
 * 3. Reads ONLY this folder's direct entries on disk, indexing playable videos/audio/files,
 *    attaching folder posters & subtitles, and indexing nested subfolders (plus 1-level wrapper
 *    folders if no direct media files exist at top level).
 * 4. Strictly READ-ONLY on disk.
 */
function syncFolderOnDemand(db, sectionRow, folderItem, options = {}) {
  const result = {
    ok: false,
    resolvedDir: '',
    relinkedCount: 0,
    addedCount: 0,
    updatedCount: 0,
    childrenCount: 0,
    changed: false
  };
  if (!db || !sectionRow || !folderItem) return result;

  const resolvedDir = resolveDiskFolderForItem(db, sectionRow, folderItem);
  result.resolvedDir = resolvedDir;
  const resolvedDirKey = resolvedDir ? canonicalPathKey(resolvedDir) : '';
  const folderRelClean = String(folderItem.relative_path || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  const isMoviesSection = String(sectionRow.section_type || '').toLowerCase() === 'movies';

  // Step 1: Re-link orphaned existing DB items in this section whose parent path is this folder
  try {
    const candidates = db.prepare(
      'SELECT id, parent_item_id, full_path, relative_path FROM library_items WHERE section_id = ? AND id != ? AND is_hidden = 0'
    ).all(sectionRow.id, folderItem.id);
    const relinkStmt = db.prepare(
      "UPDATE library_items SET parent_item_id = ?, updated_at = datetime('now') WHERE id = ?"
    );
    for (const row of candidates) {
      if (Number(row.parent_item_id || 0) === Number(folderItem.id)) continue;
      let isDirectChild = false;
      if (resolvedDirKey && row.full_path) {
        const rowParentKey = canonicalPathKey(path.dirname(normalizeDiskPath(row.full_path)));
        if (rowParentKey && rowParentKey === resolvedDirKey) {
          isDirectChild = true;
        }
      }
      if (!isDirectChild && folderRelClean && row.relative_path) {
        const rowRel = String(row.relative_path).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
        if (rowRel.toLowerCase().startsWith(folderRelClean.toLowerCase() + '/')) {
          const rest = rowRel.slice(folderRelClean.length + 1);
          if (rest && !rest.includes('/')) {
            isDirectChild = true;
          }
        }
      }
      if (isDirectChild) {
        relinkStmt.run(folderItem.id, row.id);
        result.relinkedCount += 1;
        result.changed = true;
      }
    }
  } catch (_relinkErr) { /* non-fatal */ }

  // Step 2: Direct targeted disk scan of ONLY this folder (fast O(entries-in-folder), protected by per-path lock)
  if (resolvedDir) {
    // Auto-heal symbol-drifted folderItem.full_path / path_norm immediately in DB
    try {
      const nextNorm = normalizePathNorm(resolvedDir);
      if (
        canonicalPathKey(folderItem.full_path) !== canonicalPathKey(resolvedDir) ||
        String(folderItem.path_norm || '') !== nextNorm
      ) {
        db.prepare("UPDATE library_items SET full_path = ?, path_norm = ?, updated_at = datetime('now') WHERE id = ?")
          .run(resolvedDir, nextNorm, folderItem.id);
        folderItem.full_path = resolvedDir;
        folderItem.path_norm = nextNorm;
        result.changed = true;
      }
    } catch (_healSelfErr) { /* non-fatal */ }

    const folderLock = tryAcquirePathScanLock(resolvedDir, `folder:${folderItem.id}`);
    if (!folderLock.acquired) {
      result.locked = true;
      result.childrenCount = Number(
        db.prepare('SELECT COUNT(*) AS c FROM library_items WHERE parent_item_id = ? AND is_hidden = 0').get(folderItem.id)?.c || 0
      );
      result.ok = result.childrenCount > 0;
      return result;
    }

    try {
    const insertAutoItem = db.prepare(`
      INSERT INTO library_items (
        section_id, parent_item_id, source_type, item_type, title, custom_title, subtitle,
        description, article_body, full_path, path_norm, external_url, relative_path, raw_name,
        disk_poster_path, custom_poster_path, media_assets_json,
        selected_video_path, selected_subtitle_path, selected_poster_path,
        file_size, mime_type, extension,
        category, release_year, title_norm, search_text_norm,
        child_count, views, disk_mtime_ms, latest_activity_ms, first_seen_at, updated_at
      ) VALUES (
        @section_id, @parent_item_id, 'auto', @item_type, @title, '', @subtitle,
        '', '', @full_path, @path_norm, '', @relative_path, @raw_name,
        @disk_poster_path, '', @media_assets_json,
        @selected_video_path, @selected_subtitle_path, @selected_poster_path,
        @file_size, @mime_type, @extension,
        @category, @release_year, @title_norm, @search_text_norm,
        0, 0, @disk_mtime_ms, @latest_activity_ms, datetime('now'), datetime('now')
      )
    `);
    const updateAutoItem = db.prepare(`
      UPDATE library_items SET
        parent_item_id = @parent_item_id,
        item_type = @item_type,
        title = @title,
        subtitle = @subtitle,
        full_path = @full_path,
        path_norm = @path_norm,
        relative_path = @relative_path,
        raw_name = @raw_name,
        disk_poster_path = @disk_poster_path,
        media_assets_json = @media_assets_json,
        selected_video_path = @selected_video_path,
        selected_subtitle_path = @selected_subtitle_path,
        selected_poster_path = @selected_poster_path,
        file_size = @file_size,
        mime_type = @mime_type,
        extension = @extension,
        category = @category,
        release_year = @release_year,
        title_norm = @title_norm,
        search_text_norm = @search_text_norm,
        disk_mtime_ms = @disk_mtime_ms,
        updated_at = datetime('now')
      WHERE id = @id
    `);
    const delSearchTokensStmt = db.prepare('DELETE FROM search_tokens WHERE item_id = ?');
    const insSearchTokenStmt = db.prepare(
      'INSERT OR REPLACE INTO search_tokens (token, item_id, section_id, weight) VALUES (?, ?, ?, ?)'
    );

    const existingSectionRows = db
      .prepare('SELECT * FROM library_items WHERE section_id = ?')
      .all(sectionRow.id);
    const existingByKey = new Map();
    const existingByPathNorm = new Map();
    for (const r of existingSectionRows) {
      const k = canonicalPathKey(r.full_path);
      const pn = r.path_norm || normalizePathNorm(r.full_path);
      if (k && !existingByKey.has(k)) existingByKey.set(k, r);
      if (pn && !existingByPathNorm.has(pn)) existingByPathNorm.set(pn, r);
    }

    const upsertChild = (payload) => {
      const key = canonicalPathKey(payload.full_path);
      const pathNorm = normalizePathNorm(payload.full_path);
      if (!key) return null;
      const existing = existingByKey.get(key) || (pathNorm ? existingByPathNorm.get(pathNorm) : null);
      if (existing && String(existing.source_type || '') === 'manual') {
        if (Number(existing.parent_item_id || 0) !== Number(payload.parent_item_id || 0)) {
          db.prepare("UPDATE library_items SET parent_item_id = ?, updated_at = datetime('now') WHERE id = ?")
            .run(payload.parent_item_id, existing.id);
          result.updatedCount += 1;
          result.changed = true;
        }
        return existing.id;
      }

      const finalPayload = { ...payload, path_norm: pathNorm };
      if (existing && !finalPayload.disk_poster_path && existing.disk_poster_path && fs.existsSync(existing.disk_poster_path)) {
        finalPayload.disk_poster_path = existing.disk_poster_path;
      }
      const searchFields = buildItemSearchFields({
        ...finalPayload,
        custom_title: existing?.custom_title || '',
        description: existing?.description || '',
        category: existing?.category || '',
        release_year: existing?.release_year || null
      }, sectionRow);
      const enriched = {
        ...finalPayload,
        category: searchFields.category,
        release_year: searchFields.release_year,
        title_norm: searchFields.title_norm,
        search_text_norm: searchFields.search_text_norm
      };

      if (existing) {
        updateAutoItem.run({ ...enriched, id: existing.id });
        delSearchTokensStmt.run(existing.id);
        for (const [tok, w] of searchFields.tokenWeights.entries()) {
          insSearchTokenStmt.run(tok, existing.id, sectionRow.id, w);
        }
        existingByKey.set(key, { ...existing, ...enriched });
        if (pathNorm) existingByPathNorm.set(pathNorm, { ...existing, ...enriched });
        result.updatedCount += 1;
        result.changed = true;
        return existing.id;
      }

      const insertedNowMs = Date.now();
      const insertedActivityMs = Math.max(Number(finalPayload.disk_mtime_ms || 0), insertedNowMs);
      const ins = insertAutoItem.run({ ...enriched, latest_activity_ms: insertedActivityMs });
      for (const [tok, w] of searchFields.tokenWeights.entries()) {
        insSearchTokenStmt.run(tok, ins.lastInsertRowid, sectionRow.id, w);
      }
      const createdRow = { id: ins.lastInsertRowid, ...enriched };
      existingByKey.set(key, createdRow);
      if (pathNorm) existingByPathNorm.set(pathNorm, createdRow);
      result.addedCount += 1;
      result.changed = true;
      return ins.lastInsertRowid;
    };

    const scanSingleDirectory = (targetDir, targetParentId, relBase, allowNestedWrapper) => {
      let entries;
      try {
        entries = fs.readdirSync(targetDir, { withFileTypes: true });
      } catch (_readErr) {
        return { count: 0, latestMs: 0 };
      }

      const inspection = inspectMovieDirectory(targetDir, entries, () => {});
      const folderPoster = findFolderPosterFile(entries, targetDir);
      const defaultSubtitle = selectBestSubtitleFile(inspection.subtitles);
      const activeSubPath = defaultSubtitle ? defaultSubtitle.path : '';
      const imageLookup = new Map();
      for (const e of entries) {
        if (!e.isFile() || e.isSymbolicLink() || shouldIgnoreEntry(e.name)) continue;
        const ext = path.extname(e.name).toLowerCase();
        if (IMAGE_EXTENSIONS.has(ext)) {
          const base = path.basename(e.name, ext).normalize('NFC').toLowerCase();
          if (!imageLookup.has(base)) imageLookup.set(base, path.join(targetDir, e.name));
        }
      }

      const childFolders = [];
      let directFilesCount = 0;
      let latestMs = Number(folderItem.disk_mtime_ms || 0);

      for (const entry of entries) {
        if (entry.isSymbolicLink() || shouldIgnoreEntry(entry.name)) continue;
        const fullPath = path.join(targetDir, entry.name);
        const relPath = relBase ? `${relBase}/${entry.name}` : entry.name;

        if (entry.isDirectory()) {
          if (isNonPlayableEmptyHelperDir(entry.name, fullPath)) continue;
          let st;
          try { st = fs.statSync(fullPath); } catch (_e) { continue; }
          const mtimeMs = Math.round(st.mtimeMs || Date.now());
          latestMs = Math.max(latestMs, mtimeMs);

          let subInspection = null;
          if (isMoviesSection) {
            try {
              const subEntries = fs.readdirSync(fullPath, { withFileTypes: true });
              subInspection = inspectMovieDirectory(fullPath, subEntries, () => {});
            } catch (_subReadErr) {
              subInspection = null;
            }
          }
          const hasNestedVideoSubdirs = isMoviesSection && subInspection
            ? subInspection.otherSubdirs.some((sd) => directoryContainsVideo(path.join(fullPath, sd.name), 2))
            : false;

          if (isMoviesSection && subInspection && subInspection.videos.length > 0 && !hasNestedVideoSubdirs) {
            const bestVid = selectBestVideoFile(subInspection.videos);
            const bestSub = selectBestSubtitleFile(subInspection.subtitles);
            const bestImg = selectBestPosterImage(subInspection.images);
            const actVid = bestVid ? bestVid.path : '';
            const actSub = bestSub ? bestSub.path : '';
            const actImg = bestImg ? bestImg.path : '';
            const assetsBundle = {
              videos: subInspection.videos.map((v) => ({ ...v, isDefault: canonicalPathKey(v.path) === canonicalPathKey(actVid) })),
              subtitles: subInspection.subtitles.map((s) => ({ ...s, isDefault: canonicalPathKey(s.path) === canonicalPathKey(actSub) })),
              images: subInspection.images.map((img) => ({ ...img, isDefault: canonicalPathKey(img.path) === canonicalPathKey(actImg) }))
            };
            const subParts = [];
            if (bestVid) {
              const extLbl = bestVid.ext.replace('.', '').toUpperCase();
              if (extLbl) subParts.push(extLbl);
              if (bestVid.sizeFormatted) subParts.push(bestVid.sizeFormatted);
            }
            if (subInspection.subtitles.length > 0) {
              subParts.push(subInspection.subtitles.length === 1 ? 'مترجم' : `${subInspection.subtitles.length} ترجمات`);
            }
            upsertChild({
              section_id: sectionRow.id,
              parent_item_id: targetParentId,
              item_type: 'movie',
              title: String(entry.name || '').normalize('NFC').trim() || cleanDisplayTitle(entry.name, true),
              subtitle: subParts.join(' • ') || sectionRow.name,
              full_path: fullPath,
              relative_path: relPath,
              raw_name: entry.name,
              disk_poster_path: actImg,
              media_assets_json: JSON.stringify(assetsBundle),
              selected_video_path: actVid,
              selected_subtitle_path: actSub,
              selected_poster_path: actImg,
              file_size: bestVid ? bestVid.size : 0,
              mime_type: bestVid ? bestVid.mimeType : 'video/mp4',
              extension: bestVid ? bestVid.ext : '',
              disk_mtime_ms: Math.max(mtimeMs, subInspection.latestMtimeMs || 0),
              latest_activity_ms: Math.max(mtimeMs, subInspection.latestMtimeMs || 0)
            });
            directFilesCount += 1;
          } else {
            let subPoster = '';
            try {
              const subFolderEntries = fs.readdirSync(fullPath, { withFileTypes: true });
              subPoster = findFolderPosterFile(subFolderEntries, fullPath);
            } catch (_subPErr) { subPoster = ''; }
            const subId = upsertChild({
              section_id: sectionRow.id,
              parent_item_id: targetParentId,
              item_type: 'folder',
              title: cleanDisplayTitle(entry.name, true),
              subtitle: sectionRow.name,
              full_path: fullPath,
              relative_path: relPath,
              raw_name: entry.name,
              disk_poster_path: subPoster,
              media_assets_json: '{}',
              selected_video_path: '',
              selected_subtitle_path: '',
              selected_poster_path: subPoster,
              file_size: 0,
              mime_type: '',
              extension: '',
              disk_mtime_ms: mtimeMs,
              latest_activity_ms: mtimeMs
            });
            if (subId) {
              childFolders.push({ id: subId, fullPath, relPath });
            }
          }
          continue;
        }

        if (!entry.isFile()) continue;
        const ext = path.extname(entry.name).toLowerCase();
        if (IMAGE_EXTENSIONS.has(ext) || SUBTITLE_EXTENSIONS.has(ext)) continue;
        const itemType = classifyFileExtension(ext);
        if (!itemType) continue;

        let st;
        try { st = fs.statSync(fullPath); } catch (_e) { continue; }
        const mtimeMs = Math.round(st.mtimeMs || Date.now());
        latestMs = Math.max(latestMs, mtimeMs);
        const baseLower = path.basename(entry.name, ext).normalize('NFC').toLowerCase();
        const sidecarPoster = imageLookup.get(baseLower) || folderPoster || '';
        const mimeType = getMimeType(fullPath);

        let assetsJson = '{}';
        let selSub = '';
        if (itemType === 'video' && inspection.subtitles.length > 0) {
          const matchingSub = inspection.subtitles.find(
            (s) => path.basename(s.name, s.ext).normalize('NFC').toLowerCase() === baseLower
          ) || defaultSubtitle;
          selSub = matchingSub ? matchingSub.path : activeSubPath;
          assetsJson = JSON.stringify({
            videos: [{
              name: entry.name.normalize('NFC'),
              displayName: cleanDisplayTitle(entry.name, false),
              path: fullPath,
              ext,
              size: st.size,
              sizeFormatted: formatFileSize(st.size),
              mimeType,
              isDefault: true
            }],
            subtitles: inspection.subtitles.map((s) => ({
              ...s,
              isDefault: canonicalPathKey(s.path) === canonicalPathKey(selSub)
            })),
            images: inspection.images.map((img) => ({
              ...img,
              isDefault: canonicalPathKey(img.path) === canonicalPathKey(sidecarPoster)
            }))
          });
        }

        upsertChild({
          section_id: sectionRow.id,
          parent_item_id: targetParentId,
          item_type: itemType,
          title: cleanDisplayTitle(entry.name, false),
          subtitle: `${ext.replace('.', '').toUpperCase()} • ${formatFileSize(st.size)}${selSub ? ' • مترجم' : ''}`,
          full_path: fullPath,
          relative_path: relPath,
          raw_name: entry.name,
          disk_poster_path: sidecarPoster,
          media_assets_json: assetsJson,
          selected_video_path: itemType === 'video' ? fullPath : '',
          selected_subtitle_path: selSub,
          selected_poster_path: sidecarPoster,
          file_size: st.size,
          mime_type: mimeType,
          extension: ext,
          disk_mtime_ms: mtimeMs,
          latest_activity_ms: mtimeMs
        });
        directFilesCount += 1;
      }

      // Always pre-index 1 level inside direct child subfolders (up to 24 subfolders) when no direct media
      // files exist at top level (e.g. Itlu Me Yedhava (2025)/1080p/Itlu.mkv or Season 1/EP01.mp4),
      // so both this folder AND its immediate subfolders open with playable items immediately.
      if (allowNestedWrapper && childFolders.length > 0 && childFolders.length <= 24) {
        for (const cf of childFolders) {
          const existingKids = Number(
            db.prepare('SELECT COUNT(*) AS c FROM library_items WHERE parent_item_id = ? AND is_hidden = 0').get(cf.id)?.c || 0
          );
          if (existingKids === 0) {
            const subRes = scanSingleDirectory(cf.fullPath, cf.id, cf.relPath, false);
            if (subRes.count > 0) {
              db.prepare('UPDATE library_items SET child_count = ?, latest_activity_ms = ? WHERE id = ?')
                .run(subRes.count, Math.max(latestMs, subRes.latestMs), cf.id);
              latestMs = Math.max(latestMs, subRes.latestMs);
            }
          }
        }
      }

      return { count: directFilesCount + childFolders.length, latestMs, folderPoster };
    };

    const runFolderTx = db.transaction(() => {
      const scanRes = scanSingleDirectory(resolvedDir, folderItem.id, folderRelClean, true);
      const totalChildren = Number(
        db.prepare('SELECT COUNT(*) AS c FROM library_items WHERE parent_item_id = ? AND is_hidden = 0').get(folderItem.id)?.c || 0
      );
      result.childrenCount = totalChildren;
      if (totalChildren !== Number(folderItem.child_count || 0) || scanRes.latestMs > Number(folderItem.latest_activity_ms || 0)) {
        const nextPoster = (!folderItem.disk_poster_path || !fs.existsSync(folderItem.disk_poster_path))
          ? (scanRes.folderPoster || '')
          : folderItem.disk_poster_path;
        db.prepare(`
          UPDATE library_items
          SET child_count = ?,
              latest_activity_ms = ?,
              disk_poster_path = CASE WHEN ? != '' THEN ? ELSE disk_poster_path END,
              updated_at = datetime('now')
          WHERE id = ?
        `).run(
          totalChildren,
          Math.max(Number(folderItem.latest_activity_ms || 0), scanRes.latestMs || Date.now()),
          nextPoster || '',
          nextPoster || '',
          folderItem.id
        );
        result.changed = true;
      }
    });

    try {
      runFolderTx();
      result.ok = true;
    } catch (err) {
      if (options.logger && typeof options.logger.warn === 'function') {
        options.logger.warn(`ON_DEMAND_FOLDER_SYNC_WARN: ${err.message}`, { folderId: folderItem.id, resolvedDir });
      }
    } finally {
      releasePathScanLock(folderLock.key);
    }
    } catch (_outerLockErr) {
      releasePathScanLock(folderLock.key);
      throw _outerLockErr;
    }
  } else {
    result.childrenCount = Number(
      db.prepare('SELECT COUNT(*) AS c FROM library_items WHERE parent_item_id = ? AND is_hidden = 0').get(folderItem.id)?.c || 0
    );
    result.ok = result.childrenCount > 0;
  }

  if (result.changed && !options.deferPersist && typeof db.persist === 'function') {
    db.persist();
  }
  return result;
}

module.exports = {
  VIDEO_EXTENSIONS,
  SUBTITLE_EXTENSIONS,
  IMAGE_EXTENSIONS,
  getMimeType,
  classifyFileExtension,
  isWindowsDrivePath,
  normalizeDiskPath,
  normalizePathNorm,
  canonicalPathKey,
  isPathInsideRoot,
  isStrictSubPath,
  isBlockedSystemPath,
  isWithinAllowedEnvRoots,
  shouldIgnoreEntry,
  cleanDisplayTitle,
  formatFileSize,
  naturalCompare,
  parseIsoMs,
  parseScanPaths,
  parseMovieAssetsJson,
  scorePosterCandidate,
  selectBestPosterImage,
  selectBestVideoFile,
  selectBestSubtitleFile,
  findFolderPosterFile,
  convertSubtitleBufferToVtt,
  listAvailableDrives,
  normalizeFolderMatchKey,
  normalizeFolderLooseKey,
  matchDirEntryName,
  resolveExistingDiskPathFuzzy,
  resolveSubSectionDiskFolder,
  resolveDiskFolderForItem,
  isPathScanLocked,
  tryAcquirePathScanLock,
  releasePathScanLock,
  withPathScanLock,
  getActivePathScanLocks,
  syncFolderOnDemand,
  syncSection,
  syncAllAutoSections,
  syncAllAutoSectionsAsync
};

