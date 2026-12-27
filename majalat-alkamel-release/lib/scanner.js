'use strict';

const fs = require('fs');
const path = require('path');
const mime = require('mime-types');
const { recordScanError, clearSectionScanErrors, buildItemSearchFields } = require('./db');

const MAX_SCAN_DEPTH = 18;

const VIDEO_EXTENSIONS = new Set([
  '.mp4', '.mkv', '.avi', '.mov', '.webm', '.m4v', '.ts', '.m2ts', '.flv', '.wmv', '.mpg', '.mpeg', '.3gp'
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
    if (logger && typeof logger.warn === 'function') {
      logger.warn('SCAN_ERROR', `${sectionRow.name}: ${message}`, {
        sectionId: sectionRow.id,
        targetPath,
        errorCode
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
      description, article_body, full_path, external_url, relative_path, raw_name,
      disk_poster_path, custom_poster_path, media_assets_json,
      selected_video_path, selected_subtitle_path, selected_poster_path,
      file_size, mime_type, extension,
      category, release_year, title_norm, search_text_norm,
      child_count, views, disk_mtime_ms, latest_activity_ms, first_seen_at, updated_at
    ) VALUES (
      @section_id, @parent_item_id, 'auto', @item_type, @title, '', @subtitle,
      '', '', @full_path, '', @relative_path, @raw_name,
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

  // Build canonical path lookup map to prevent any duplicate entries on Arabic/Windows re-scans
  const existingAutoRows = db
    .prepare("SELECT * FROM library_items WHERE section_id = ? AND source_type = 'auto' ORDER BY id ASC")
    .all(sectionRow.id);
  const existingByKey = new Map();
  const duplicateRowIds = [];
  for (const row of existingAutoRows) {
    const key = canonicalPathKey(row.full_path);
    if (!key) continue;
    if (existingByKey.has(key)) {
      duplicateRowIds.push(row.id);
    } else {
      existingByKey.set(key, row);
    }
  }

  const seenKeys = new Set();
  const accessibleRoots = [];
  const offlineRoots = [];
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
      if (seenKeys.has(key)) {
        const already = existingByKey.get(key);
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

      const existing = existingByKey.get(key);
      if (existing && !payload.disk_poster_path && existing.disk_poster_path && fs.existsSync(existing.disk_poster_path)) {
        payload = { ...payload, disk_poster_path: existing.disk_poster_path };
      }
      if (isExistingUnchanged(existing, payload)) {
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
        selected_video_path: payload.selected_video_path,
        selected_subtitle_path: payload.selected_subtitle_path,
        selected_poster_path: payload.selected_poster_path,
        category: searchFields.category,
        release_year: searchFields.release_year,
        child_count: 0,
        latest_activity_ms: insertedActivityMs
      };
      existingByKey.set(key, inserted);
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

    for (const rawPath of rawPaths) {
      const normalized = normalizeDiskPath(rawPath);
      if (!normalized || isBlockedSystemPath(normalized) || !isWithinAllowedEnvRoots(normalized)) {
        reportError(rawPath, 'PATH_BLOCKED', `مسار محظور أو غير صالح: ${rawPath}`);
        continue;
      }
      if (!fs.existsSync(normalized)) {
        offlineRoots.push(normalized);
        reportError(
          normalized,
          'DRIVE_OFFLINE',
          `القرص أو المسار غير متصل حالياً (تم الاحتفاظ بالفهرس السابق دون حذف): ${rawPath}`
        );
        continue;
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

      accessibleRoots.push(normalized);
      scanDir(normalized, null, 0, '');
    }

    // Prune ONLY auto-scanned items from currently accessible roots;
    // NEVER touch manual items AND NEVER wipe items whose external drive (e.g. H:\) is offline!
    if (accessibleRoots.length > 0) {
      const currentAuto = db
        .prepare("SELECT id, full_path FROM library_items WHERE section_id = ? AND source_type = 'auto'")
        .all(sectionRow.id);
      for (const row of currentAuto) {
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

module.exports = {
  VIDEO_EXTENSIONS,
  SUBTITLE_EXTENSIONS,
  IMAGE_EXTENSIONS,
  getMimeType,
  classifyFileExtension,
  isWindowsDrivePath,
  normalizeDiskPath,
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
  syncSection,
  syncAllAutoSections,
  syncAllAutoSectionsAsync
};
