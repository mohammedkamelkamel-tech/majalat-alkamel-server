'use strict';

const fs = require('fs');
const path = require('path');

// ============================================================================
// Phase 10: Images, File Previews, Caching, Path Guard & Resumable Streaming
// ============================================================================

const DEFAULT_ALLOWED_DOWNLOAD_EXTENSIONS = [
  '.mp4', '.mkv', '.webm', '.avi', '.mov', '.m4v', '.ogv', '.ts', '.m2ts', '.flv', '.wmv', '.mpg', '.mpeg', '.3gp', '.rm', '.rmvb',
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
  '.mp4', '.mkv', '.webm', '.avi', '.mov', '.m4v', '.ogv', '.ts', '.m2ts', '.flv', '.wmv', '.mpg', '.mpeg', '.3gp', '.rm', '.rmvb'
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

const VIDEO_COMPAT_CACHE_MAX = 2500;
const videoCompatCache = new Map();
const videoCompatPathCache = new Map();

const STRICT_VIDEO_MIME_MAP = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mkv': 'video/x-matroska',
  '.webm': 'video/webm',
  '.ogv': 'video/ogg',
  '.mov': 'video/quicktime',
  '.avi': 'video/x-msvideo',
  '.ts': 'video/mp2t',
  '.m2ts': 'video/mp2t',
  '.flv': 'video/x-flv',
  '.wmv': 'video/x-ms-wmv',
  '.mpg': 'video/mpeg',
  '.mpeg': 'video/mpeg',
  '.rm': 'application/vnd.rn-realmedia',
  '.rmvb': 'application/vnd.rn-realmedia',
  '.3gp': 'video/3gpp'
};

const UNSUPPORTED_WEB_VIDEO_EXTS = new Set(['.mkv', '.avi', '.wmv', '.flv', '.ts', '.m2ts', '.mpg', '.mpeg', '.3gp', '.rm', '.rmvb']);
const HEVC_FILENAME_RE = /(?:^|[\s._\-\(\[])(?:hevc|h\.?265|x265|10bit|hi10p)(?=$|[\s._\-\)\]])/i;
const LEGACY_CODEC_FILENAME_RE = /(?:^|[\s._\-\(\[])(?:xvid|divx|mpeg2|wmv|rmvb|realvideo)(?=$|[\s._\-\)\]])/i;

function scanVideoHeaderForCodec(headBuf, tailBuf, ext) {
  const combined = tailBuf && tailBuf.length > 0 ? Buffer.concat([headBuf, tailBuf]) : headBuf;
  if (!combined || combined.length < 16) return { codec: '', incompatible: false, reasonCode: 'ok' };
  const ascii = combined.toString('latin1');

  // RealMedia (.RMF header: 0x2E 0x52 0x4D 0x46) or .rm / .rmvb extension
  const isRealMedia = headBuf[0] === 0x2e && headBuf[1] === 0x52 && headBuf[2] === 0x4d && headBuf[3] === 0x46;
  if (isRealMedia || ext === '.rm' || ext === '.rmvb') {
    return {
      codec: ext === '.rmvb' ? 'RealVideo (RMVB)' : 'RealMedia (RM)',
      incompatible: true,
      reasonCode: 'unsupported_container'
    };
  }

  // AVI container (RIFF....AVI )
  const isAvi = headBuf[0] === 0x52 && headBuf[1] === 0x49 && headBuf[2] === 0x46 && headBuf[3] === 0x46 && ascii.slice(8, 12) === 'AVI ';
  if (isAvi || ext === '.avi') {
    if (ascii.includes('XVID') || ascii.includes('xvid') || ascii.includes('DX50') || ascii.includes('DIVX')) {
      return { codec: 'AVI (Xvid / DivX)', incompatible: true, reasonCode: 'unsupported_container' };
    }
    return { codec: 'AVI', incompatible: true, reasonCode: 'unsupported_container' };
  }

  // MPEG-1 / MPEG-2 Program Stream (0x00 0x00 0x01 0xBA or 0xB3)
  const isMpegPs = headBuf[0] === 0x00 && headBuf[1] === 0x00 && headBuf[2] === 0x01 && (headBuf[3] === 0xba || headBuf[3] === 0xb3);
  if (isMpegPs || ext === '.mpg' || ext === '.mpeg') {
    return { codec: 'MPEG-1/2', incompatible: true, reasonCode: 'unsupported_container' };
  }

  // Matroska / WebM EBML header check (0x1A 0x45 0xDF 0xA3)
  const isEbml = headBuf[0] === 0x1a && headBuf[1] === 0x45 && headBuf[2] === 0xdf && headBuf[3] === 0xa3;
  if (isEbml || ext === '.mkv' || ext === '.webm') {
    if (ascii.includes('V_MPEGH/ISO/HEVC')) {
      return { codec: 'H.265 (HEVC)', incompatible: true, reasonCode: 'hevc_codec' };
    }
    if (ascii.includes('V_MS/VFW/FOURCC') || ascii.includes('V_MPEG4/ISO/ASP') || ascii.includes('V_MPEG2')) {
      return { codec: 'MPEG-4 / Xvid', incompatible: true, reasonCode: 'unsupported_video_codec' };
    }
    if (ascii.includes('V_MPEG4/ISO/AVC')) {
      return {
        codec: 'H.264 (MKV)',
        incompatible: ext === '.mkv',
        reasonCode: ext === '.mkv' ? 'unsupported_container' : 'ok'
      };
    }
    if (ascii.includes('V_VP9') || ascii.includes('V_VP8')) {
      return { codec: ascii.includes('V_VP9') ? 'VP9' : 'VP8', incompatible: ext === '.mkv', reasonCode: ext === '.mkv' ? 'unsupported_container' : 'ok' };
    }
    if (ascii.includes('V_AV1')) {
      return { codec: 'AV1', incompatible: ext === '.mkv', reasonCode: ext === '.mkv' ? 'unsupported_container' : 'ok' };
    }
  }

  // ISO BMFF (MP4 / M4V / MOV) FourCC atom scan (hvc1, hev1, dvh1, dvhe, mp4v, avc1, av01)
  if (ascii.includes('hvc1') || ascii.includes('hev1') || ascii.includes('dvh1') || ascii.includes('dvhe')) {
    return { codec: 'H.265 (HEVC)', incompatible: true, reasonCode: 'hevc_codec' };
  }
  if (ascii.includes('mp4v') || ascii.includes('XVID') || ascii.includes('DX50') || ascii.includes('DIVX')) {
    return { codec: 'MPEG-4 / Xvid', incompatible: true, reasonCode: 'unsupported_video_codec' };
  }
  if (ascii.includes('avc1') || ascii.includes('avc3')) {
    return { codec: 'H.264 (AVC)', incompatible: false, reasonCode: 'ok' };
  }
  if (ascii.includes('av01')) {
    return { codec: 'AV1', incompatible: false, reasonCode: 'ok' };
  }
  if (ascii.includes('vp09') || ascii.includes('vp08')) {
    return { codec: 'VP9/VP8', incompatible: false, reasonCode: 'ok' };
  }

  return { codec: '', incompatible: false, reasonCode: 'ok' };
}

/**
 * Lightweight zero-RAM browser video compatibility inspector.
 * Reads at most 64KB from the file start and 64KB from the file end (for tail moov atoms).
 */
function inspectVideoCompatibility(filePath, options = {}) {
  const raw = String(filePath || '').trim();
  const skipDiskRead = Boolean(options && options.skipDiskRead);
  const ext = path.extname(raw).toLowerCase();
  const mimeType = STRICT_VIDEO_MIME_MAP[ext] || 'application/octet-stream';
  const baseName = path.basename(raw);

  if (!ext || !VIDEO_EXTENSIONS.has(ext)) {
    return {
      ext,
      mimeType,
      videoCodec: '',
      browserCompatible: true,
      compatibilityNote: '',
      reasonCode: 'ok'
    };
  }

  // Zero-disk-I/O fast path for list/browse/shelf serialization: reuse deep cache if available, else heuristics only
  if (skipDiskRead) {
    if (raw && videoCompatPathCache.has(raw)) {
      return videoCompatPathCache.get(raw);
    }
    const nameKey = `fast:${raw}`;
    if (videoCompatCache.has(nameKey)) {
      return videoCompatCache.get(nameKey);
    }
  }

  let st = null;
  if (!skipDiskRead) {
    try {
      if (raw && fs.existsSync(raw)) {
        const s = fs.statSync(raw);
        if (s.isFile()) st = s;
      }
    } catch (_e) { /* fallback to extension/filename heuristics */ }
  }

  const cacheKey = skipDiskRead
    ? `fast:${raw}`
    : (st ? `${raw}|${st.size}|${Math.round(st.mtimeMs || 0)}` : `name:${raw}`);
  if (videoCompatCache.has(cacheKey)) {
    return videoCompatCache.get(cacheKey);
  }

  let headerScan = { codec: '', incompatible: false, reasonCode: 'ok' };
  if (!skipDiskRead && st && st.size >= 16) {
    let fd = null;
    try {
      fd = fs.openSync(raw, 'r');
      const headLen = Math.min(st.size, 65536);
      const headBuf = Buffer.alloc(headLen);
      const headRead = fs.readSync(fd, headBuf, 0, headLen, 0);
      let tailBuf = null;
      if (st.size > 65536 && (ext === '.mp4' || ext === '.m4v' || ext === '.mov')) {
        const tailLen = Math.min(st.size - headLen, 65536);
        tailBuf = Buffer.alloc(tailLen);
        const tailRead = fs.readSync(fd, tailBuf, 0, tailLen, st.size - tailLen);
        if (tailRead < tailLen) tailBuf = tailBuf.subarray(0, Math.max(0, tailRead));
      }
      headerScan = scanVideoHeaderForCodec(headBuf.subarray(0, Math.max(0, headRead)), tailBuf, ext);
    } catch (_e) {
      /* non-fatal */
    } finally {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch (_e) {}
      }
    }
  }

  let videoCodec = headerScan.codec;
  let incompatible = headerScan.incompatible;
  let reasonCode = headerScan.reasonCode;

  if (!incompatible && HEVC_FILENAME_RE.test(baseName)) {
    videoCodec = videoCodec || 'H.265 (HEVC)';
    incompatible = true;
    reasonCode = 'hevc_codec';
  } else if (!incompatible && LEGACY_CODEC_FILENAME_RE.test(baseName)) {
    videoCodec = videoCodec || 'Xvid / MPEG-4';
    incompatible = true;
    reasonCode = 'unsupported_video_codec';
  }

  if (UNSUPPORTED_WEB_VIDEO_EXTS.has(ext)) {
    incompatible = true;
    if (!videoCodec) videoCodec = ext.replace('.', '').toUpperCase();
    if (reasonCode === 'ok') reasonCode = 'unsupported_container';
  }

  let compatibilityNote = '';
  if (incompatible) {
    if (reasonCode === 'hevc_codec') {
      compatibilityNote = `ترميز ${videoCodec || 'H.265 / HEVC'} قد يعمل بالصوت فقط بدون صورة في بعض المتصفحات — يُنصح بالفتح في مشغّل خارجي (VLC / MX) أو التحويل إلى H.264 MP4.`;
    } else if (reasonCode === 'unsupported_container') {
      compatibilityNote = `صيغة ${ext.toUpperCase()} (${videoCodec || 'غير مدعومة بالكامل في المتصفح'}) قد لا تعرض الصورة في المتصفح — يُنصح بالمشغّل الخارجي أو التحويل إلى MP4 (H.264).`;
    } else {
      compatibilityNote = `ترميز الفيديو (${videoCodec || ext.toUpperCase()}) غير مدعوم داخل المتصفح — يُنصح بالفتح في مشغّل خارجي (VLC / MX).`;
    }
  }

  const result = {
    ext,
    mimeType,
    videoCodec,
    browserCompatible: !incompatible,
    compatibilityNote,
    reasonCode
  };

  if (videoCompatCache.size >= VIDEO_COMPAT_CACHE_MAX) {
    const oldestKey = videoCompatCache.keys().next().value;
    if (oldestKey !== undefined) videoCompatCache.delete(oldestKey);
  }
  videoCompatCache.set(cacheKey, result);
  if (!skipDiskRead && raw) {
    if (videoCompatPathCache.size >= VIDEO_COMPAT_CACHE_MAX) {
      const oldestPath = videoCompatPathCache.keys().next().value;
      if (oldestPath !== undefined) videoCompatPathCache.delete(oldestPath);
    }
    videoCompatPathCache.set(raw, result);
  }
  return result;
}

function getImageCacheStats() {
  return {
    cachedEntries: imageMetaCache.size,
    maxEntries: IMAGE_META_CACHE_MAX
  };
}

function clearImageMetaCache() {
  imageMetaCache.clear();
  videoCompatCache.clear();
  videoCompatPathCache.clear();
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
  inspectVideoCompatibility,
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
