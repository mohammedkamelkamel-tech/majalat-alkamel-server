'use strict';

const fs = require('fs');
const path = require('path');

// ============================================================================
// Phase 10: Images, File Previews, Caching, Path Guard & Resumable Streaming
// ============================================================================

const DEFAULT_ALLOWED_DOWNLOAD_EXTENSIONS = [
  '.mp4', '.mkv', '.webm', '.avi', '.mov', '.m4v', '.ogv', '.ts', '.m2ts', '.flv', '.wmv', '.mpg', '.mpeg', '.3gp',
  '.mp3', '.m4a', '.wav', '.ogg', '.flac', '.aac',
  '.jpg', '.jpeg', '.png', '.webp', '.gif', '.bmp', '.avif',
  '.pdf', '.txt', '.md', '.csv', '.json', '.xml',
  '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.epub',
  '.zip', '.rar', '.7z', '.tar', '.gz',
  '.srt', '.vtt', '.ass', '.ssa', '.sub'
];

// Hard-blocked server/credential/script extensions that must NEVER be publicly downloadable
const HARD_BLOCKED_EXTENSIONS = new Set([
  '.env', '.db', '.sqlite', '.sqlite3', '.db-wal', '.db-shm', '.db-journal',
  '.key', '.pem', '.p12', '.pfx', '.jks', '.crt', '.csr',
  '.htpasswd', '.htaccess', '.npmrc', '.ssh',
  '.ps1', '.bat', '.cmd', '.vbs', '.vbe', '.wsf', '.sh', '.bash', '.zsh',
  '.dll', '.sys', '.drv', '.cpl', '.scr'
]);

const SENSITIVE_BASENAMES = new Set([
  '.env', '.env.local', '.env.example',
  'magazine.db', 'magazine.db-wal', 'magazine.db-shm', 'magazine.db-journal',
  'server.config.json', 'package.json', 'package-lock.json',
  'server.js', 'id_rsa', 'id_ed25519', '.htpasswd', '.htaccess', '.npmrc'
]);

const TEXT_PREVIEW_EXTENSIONS = new Set([
  '.txt', '.md', '.markdown', '.json', '.csv', '.xml', '.log',
  '.srt', '.vtt', '.ass', '.ssa', '.sub', '.yaml', '.yml'
]);

const IMAGE_EXTENSIONS = new Set([
  '.jpg', '.jpeg', '.png', '.webp', '.gif', '.bmp', '.avif'
]);

const AUDIO_EXTENSIONS = new Set([
  '.mp3', '.m4a', '.wav', '.ogg', '.flac', '.aac'
]);

const VIDEO_EXTENSIONS = new Set([
  '.mp4', '.mkv', '.webm', '.avi', '.mov', '.m4v', '.ogv', '.ts', '.m2ts', '.flv', '.wmv', '.mpg', '.mpeg', '.3gp'
]);

// Bounded LRU cache for image metadata (dimensions + ETag + stat) — NEVER stores image bytes in RAM
const IMAGE_META_CACHE_MAX = 1000;
const imageMetaCache = new Map();

function normalizeExtensionToken(raw) {
  const cleaned = String(raw || '').trim().toLowerCase().replace(/^[*]+/, '');
  if (!cleaned) return '';
  const withDot = cleaned.startsWith('.') ? cleaned : `.${cleaned}`;
  if (!/^\.[a-z0-9][a-z0-9_-]{0,14}$/.test(withDot)) return '';
  return withDot;
}

function parseAllowedExtensions(settingValue) {
  const raw = Array.isArray(settingValue)
    ? settingValue.join(',')
    : String(settingValue || '').trim();
  const tokens = raw
    ? raw.split(/[\s,;،]+/).map(normalizeExtensionToken).filter(Boolean)
    : DEFAULT_ALLOWED_DOWNLOAD_EXTENSIONS;

  const set = new Set();
  for (const ext of tokens) {
    if (!HARD_BLOCKED_EXTENSIONS.has(ext)) {
      set.add(ext);
    }
  }
  return set;
}

function serializeAllowedExtensions(input) {
  const set = parseAllowedExtensions(input);
  return Array.from(set).join(',');
}

function isSensitiveServerFile(targetPath, protectedDirs = []) {
  if (!targetPath) return true;
  const resolved = path.resolve(String(targetPath));
  const baseLower = path.basename(resolved).toLowerCase();
  if (SENSITIVE_BASENAMES.has(baseLower)) return true;
  if (baseLower.startsWith('.env.') || baseLower.startsWith('.git')) return true;

  const ext = path.extname(baseLower);
  if (HARD_BLOCKED_EXTENSIONS.has(ext) && (baseLower.endsWith('.db') || baseLower.endsWith('.sqlite') || baseLower.endsWith('.env') || baseLower.endsWith('.key') || baseLower.endsWith('.pem'))) {
    return true;
  }

  for (const dir of protectedDirs) {
    if (!dir) continue;
    const baseDir = path.resolve(dir);
    if (resolved === baseDir || resolved.startsWith(baseDir + path.sep)) {
      return true;
    }
  }
  return false;
}

function evaluateDownloadPermission(filePath, allowedExtensionsSetting) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  const baseLower = path.basename(String(filePath || '')).toLowerCase();

  if (!ext) {
    return {
      allowed: false,
      ext: '',
      reason: 'الملفات بدون امتداد واضح غير مسموح بتنزيلها حفاظاً على أمان الشبكة.'
    };
  }
  if (SENSITIVE_BASENAMES.has(baseLower) || HARD_BLOCKED_EXTENSIONS.has(ext)) {
    return {
      allowed: false,
      ext,
      reason: `نوع الملف (${ext}) محظور أمنياً ولا يمكن تنزيله.`
    };
  }
  const allowedSet = parseAllowedExtensions(allowedExtensionsSetting);
  if (!allowedSet.has(ext)) {
    return {
      allowed: false,
      ext,
      reason: `امتداد الملف (${ext}) غير مدرج ضمن قائمة الملفات المسموح بتنزيلها في إعدادات الإدارة.`
    };
  }
  return { allowed: true, ext, reason: '' };
}

function getFilePreviewInfo(filePath, itemType = '') {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  const typeLower = String(itemType || '').toLowerCase();
  if (IMAGE_EXTENSIONS.has(ext) || typeLower === 'image') {
    return { previewType: 'image', supported: true, ext };
  }
  if (ext === '.pdf') {
    return { previewType: 'pdf', supported: true, ext };
  }
  if (TEXT_PREVIEW_EXTENSIONS.has(ext)) {
    return { previewType: 'text', supported: true, ext };
  }
  if (AUDIO_EXTENSIONS.has(ext) || typeLower === 'audio') {
    return { previewType: 'audio', supported: true, ext };
  }
  if (VIDEO_EXTENSIONS.has(ext) || typeLower === 'video' || typeLower === 'movie') {
    return { previewType: 'video', supported: true, ext };
  }
  return { previewType: 'none', supported: false, ext };
}

// ============================================================================
// Zero-RAM Header-Only Image Dimension Parser (PNG, JPEG, GIF, WEBP, BMP)
// Reads at most 64KB from the file start; never loads full images into memory.
// ============================================================================
function parsePngDimensions(buf) {
  if (buf.length < 24) return null;
  if (buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47) return null;
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  if (width > 0 && height > 0) return { width, height, format: 'png' };
  return null;
}

function parseGifDimensions(buf) {
  if (buf.length < 10) return null;
  const sig = buf.toString('ascii', 0, 6);
  if (sig !== 'GIF87a' && sig !== 'GIF89a') return null;
  const width = buf.readUInt16LE(6);
  const height = buf.readUInt16LE(8);
  if (width > 0 && height > 0) return { width, height, format: 'gif' };
  return null;
}

function parseBmpDimensions(buf) {
  if (buf.length < 26) return null;
  if (buf[0] !== 0x42 || buf[1] !== 0x4d) return null;
  const width = Math.abs(buf.readInt32LE(18));
  const height = Math.abs(buf.readInt32LE(22));
  if (width > 0 && height > 0) return { width, height, format: 'bmp' };
  return null;
}

function parseWebpDimensions(buf) {
  if (buf.length < 30) return null;
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WEBP') return null;
  const chunk = buf.toString('ascii', 12, 16);
  if (chunk === 'VP8X' && buf.length >= 30) {
    const w = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
    const h = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
    if (w > 0 && h > 0) return { width: w, height: h, format: 'webp' };
  } else if (chunk === 'VP8 ' && buf.length >= 30) {
    const w = buf.readUInt16LE(26) & 0x3fff;
    const h = buf.readUInt16LE(28) & 0x3fff;
    if (w > 0 && h > 0) return { width: w, height: h, format: 'webp' };
  } else if (chunk === 'VP8L' && buf.length >= 25) {
    const bits = buf.readUInt32LE(21);
    const w = (bits & 0x3fff) + 1;
    const h = ((bits >> 14) & 0x3fff) + 1;
    if (w > 0 && h > 0) return { width: w, height: h, format: 'webp' };
  }
  return null;
}

function parseJpegDimensions(buf) {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 9 < buf.length) {
    if (buf[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    while (offset < buf.length && buf[offset] === 0xff) offset += 1;
    if (offset >= buf.length) break;
    const marker = buf[offset];
    offset += 1;

    // Standalone markers without length
    if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      continue;
    }
    if (offset + 2 > buf.length) break;
    const segLen = buf.readUInt16BE(offset);
    if (segLen < 2) break;

    // SOF0..SOF3, SOF5..SOF7, SOF9..SOF11, SOF13..SOF15
    const isSof = (
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf)
    );
    if (isSof && offset + 7 < buf.length) {
      const height = buf.readUInt16BE(offset + 3);
      const width = buf.readUInt16BE(offset + 5);
      if (width > 0 && height > 0) return { width, height, format: 'jpeg' };
      return null;
    }
    offset += segLen;
  }
  return null;
}

function readImageDimensionsSafe(filePath) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const headerBuf = Buffer.alloc(65536);
    const bytesRead = fs.readSync(fd, headerBuf, 0, headerBuf.length, 0);
    if (bytesRead <= 0) return null;
    const slice = headerBuf.subarray(0, bytesRead);
    return (
      parsePngDimensions(slice) ||
      parseJpegDimensions(slice) ||
      parseWebpDimensions(slice) ||
      parseGifDimensions(slice) ||
      parseBmpDimensions(slice) ||
      null
    );
  } catch (_e) {
    return null;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch (_e) {}
    }
  }
}

// ============================================================================
// Strong ETag, Conditional HTTP Caching (304 Not Modified) & Image Metadata LRU
// ============================================================================
function buildStrongFileEtag(stat) {
  const sizeHex = Math.max(0, Number(stat.size || 0)).toString(16);
  const mtimeHex = Math.floor(Number(stat.mtimeMs || 0)).toString(16);
  return `"${sizeHex}-${mtimeHex}"`;
}

function getCachedImageMeta(filePath, stat) {
  const key = String(filePath || '');
  const existing = imageMetaCache.get(key);
  if (existing && existing.size === stat.size && existing.mtimeMs === stat.mtimeMs) {
    // Refresh LRU recency
    imageMetaCache.delete(key);
    imageMetaCache.set(key, existing);
    return { ...existing, cacheHit: true };
  }

  const meta = {
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    etag: buildStrongFileEtag(stat),
    lastModified: new Date(stat.mtimeMs).toUTCString(),
    dimensions: readImageDimensionsSafe(filePath)
  };
  imageMetaCache.set(key, meta);
  while (imageMetaCache.size > IMAGE_META_CACHE_MAX) {
    const oldestKey = imageMetaCache.keys().next().value;
    if (oldestKey === undefined) break;
    imageMetaCache.delete(oldestKey);
  }
  return { ...meta, cacheHit: false };
}

function matchesIfNoneMatch(ifNoneMatchHeader, etag) {
  if (!ifNoneMatchHeader || !etag) return false;
  const raw = String(ifNoneMatchHeader).trim();
  if (raw === '*') return true;
  const targetClean = etag.replace(/^W\//i, '').trim();
  return raw.split(',').some((part) => {
    const p = part.trim().replace(/^W\//i, '');
    return p === targetClean;
  });
}

function matchesIfModifiedSince(ifModifiedSinceHeader, mtimeMs) {
  if (!ifModifiedSinceHeader) return false;
  const sinceMs = Date.parse(String(ifModifiedSinceHeader));
  if (!Number.isFinite(sinceMs)) return false;
  // HTTP dates have 1-second resolution
  return Math.floor(mtimeMs / 1000) <= Math.floor(sinceMs / 1000);
}

// ============================================================================
// RFC 7233 / RFC 9110 Byte-Range & If-Range Support for Resumable Downloads
// ============================================================================
function evaluateIfRange(ifRangeHeader, etag, lastModifiedStr) {
  if (!ifRangeHeader) return true;
  const val = String(ifRangeHeader).trim();
  if (!val) return true;
  if (val.startsWith('"') || val.startsWith('W/"')) {
    // RFC 9110: If-Range requires strong ETag comparison
    if (val.startsWith('W/')) return false;
    return val === etag;
  }
  const headerMs = Date.parse(val);
  const fileMs = Date.parse(lastModifiedStr);
  if (!Number.isFinite(headerMs) || !Number.isFinite(fileMs)) return false;
  return Math.floor(headerMs / 1000) === Math.floor(fileMs / 1000);
}

function parseSingleByteRange(rangeHeader, totalSize) {
  const m = /^bytes=(\d*)-(\d*)$/i.exec(String(rangeHeader || '').trim());
  if (!m) return { ok: false };
  if (!m[1] && !m[2]) return { ok: false };
  if (totalSize <= 0) return { ok: false };

  let start = m[1] ? Number.parseInt(m[1], 10) : 0;
  let end = m[2] ? Number.parseInt(m[2], 10) : totalSize - 1;
  if (!m[1] && m[2]) {
    const suffix = Number.parseInt(m[2], 10);
    if (!Number.isFinite(suffix) || suffix <= 0) return { ok: false };
    start = Math.max(0, totalSize - suffix);
    end = totalSize - 1;
  }
  if (Number.isNaN(start) || Number.isNaN(end) || start < 0 || start >= totalSize || end < start) {
    return { ok: false };
  }
  end = Math.min(end, totalSize - 1);
  return { ok: true, start, end, chunkLength: end - start + 1 };
}

// ============================================================================
// Streamed Safe Text Preview Reader (Strictly Capped at 128 KB — Zero RAM Spike)
// ============================================================================
function readTextPreviewStreamSafe(filePath, maxBytes = 131072) {
  return new Promise((resolve, reject) => {
    fs.stat(filePath, (statErr, stat) => {
      if (statErr || !stat || !stat.isFile()) {
        return reject(statErr || new Error('File not found'));
      }
      const totalBytes = stat.size;
      if (totalBytes === 0) {
        return resolve({ text: '', truncated: false, previewBytes: 0, totalBytes: 0 });
      }
      const endByte = Math.min(totalBytes - 1, Math.max(0, maxBytes - 1));
      const chunks = [];
      let received = 0;
      const rs = fs.createReadStream(filePath, {
        start: 0,
        end: endByte,
        highWaterMark: 32 * 1024
      });
      rs.on('data', (chunk) => {
        chunks.push(chunk);
        received += chunk.length;
      });
      rs.on('error', (err) => reject(err));
      rs.on('end', () => {
        const buf = Buffer.concat(chunks, received);
        // Reject binary files pretending to be text (null byte check)
        if (buf.includes(0x00)) {
          return resolve({
            text: '',
            binaryDetected: true,
            truncated: false,
            previewBytes: received,
            totalBytes
          });
        }
        let text = buf.toString('utf8');
        if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
        resolve({
          text,
          binaryDetected: false,
          truncated: totalBytes > maxBytes,
          previewBytes: received,
          totalBytes
        });
      });
    });
  });
}

function getImageCacheStats() {
  return {
    cachedEntries: imageMetaCache.size,
    maxEntries: IMAGE_META_CACHE_MAX
  };
}

function clearImageMetaCache() {
  imageMetaCache.clear();
}

module.exports = {
  DEFAULT_ALLOWED_DOWNLOAD_EXTENSIONS,
  HARD_BLOCKED_EXTENSIONS,
  TEXT_PREVIEW_EXTENSIONS,
  IMAGE_EXTENSIONS,
  AUDIO_EXTENSIONS,
  VIDEO_EXTENSIONS,
  normalizeExtensionToken,
  parseAllowedExtensions,
  serializeAllowedExtensions,
  isSensitiveServerFile,
  evaluateDownloadPermission,
  getFilePreviewInfo,
  readImageDimensionsSafe,
  buildStrongFileEtag,
  getCachedImageMeta,
  matchesIfNoneMatch,
  matchesIfModifiedSince,
  evaluateIfRange,
  parseSingleByteRange,
  readTextPreviewStreamSafe,
  getImageCacheStats,
  clearImageMetaCache
};
