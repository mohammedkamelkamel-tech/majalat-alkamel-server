'use strict';

/**
 * Pure-JS, Zero-Dependency ZIP Reader & Writer (UTF-8 + Zip-Slip Hardened)
 *
 * Uses only Node.js built-in `zlib` so it runs 100% offline on Windows 10 LAN
 * and inside @yao-pkg/pkg standalone executables with zero native `.node` addons.
 *
 * Security guarantees:
 * - Rejects Zip Slip / Path Traversal entries (`..`, leading `/`, Windows drive roots, NUL bytes)
 * - Caps entry count, per-entry uncompressed size, and total uncompressed size (anti zip-bomb)
 * - Always parses Central Directory (handles streaming/data-descriptor ZIPs cleanly)
 */

const fs = require('fs');
const path = require('path');
const { Readable, Transform } = require('stream');
const { pipeline } = require('stream/promises');
const zlib = require('zlib');
const { promisify } = require('util');

const inflateRawAsync = promisify(zlib.inflateRaw);

const SIG_LOCAL_FILE = 0x04034b50;
const SIG_CENTRAL_DIR = 0x02014b50;
const SIG_EOCD = 0x06054b50;
const FLAG_UTF8 = 0x0800;

const DEFAULT_MAX_ENTRIES = 5000;
const DEFAULT_MAX_ENTRY_BYTES = 100 * 1024 * 1024;
const DEFAULT_MAX_TOTAL_BYTES = 350 * 1024 * 1024;

const ALREADY_COMPRESSED_EXT_RE = /\.(jpg|jpeg|png|webp|gif|avif|mp4|mkv|webm|avi|rm|rmvb|mpg|mpeg|mp3|zip|gz|7z|rar)$/i;

// Precompute IEEE 802.3 CRC-32 table
const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC32_TABLE[i] = c >>> 0;
}

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function updateCrc32(prevCrc, chunk) {
  let crc = prevCrc;
  for (let i = 0; i < chunk.length; i++) {
    crc = CRC32_TABLE[(crc ^ chunk[i]) & 0xff] ^ (crc >>> 8);
  }
  return crc;
}

function toDosTimeDate(date = new Date()) {
  const year = Math.max(1980, Math.min(2107, date.getFullYear()));
  const dosDate = ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  const dosTime = (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1);
  return { dosTime, dosDate };
}

function isZipBuffer(rawBuffer) {
  if (!Buffer.isBuffer(rawBuffer) || rawBuffer.length < 22) return false;
  const sig = rawBuffer.readUInt32LE(0);
  return sig === SIG_LOCAL_FILE || sig === SIG_EOCD || sig === 0x08074b50;
}

function sanitizeZipEntryPath(rawName) {
  const str = String(rawName || '');
  if (!str || str.includes('\0')) {
    throw new Error('تم رفض الأرشيف: يحتوي على اسم ملف فارغ أو غير صالح (NUL).');
  }

  const normalizedSlashes = str.replace(/\\/g, '/');
  if (normalizedSlashes.startsWith('/') || /^[a-zA-Z]:/.test(normalizedSlashes)) {
    throw new Error(`تم رفض الأرشيف: مسار مطلق غير مسموح داخل ZIP (${str}).`);
  }

  const isDir = normalizedSlashes.endsWith('/');
  const segments = normalizedSlashes.split('/').filter((seg) => seg !== '' && seg !== '.');
  for (const seg of segments) {
    if (seg === '..') {
      throw new Error(`تم رفض الأرشيف: تم اكتشاف محاولة اختراق مسار (Zip Slip) في (${str}).`);
    }
  }

  if (segments.length === 0) {
    return { normalized: '', isDir: true };
  }

  const normalized = segments.join('/') + (isDir ? '/' : '');
  return { normalized, isDir };
}

function findEocdOffset(buf) {
  const minOffset = Math.max(0, buf.length - 22 - 65535);
  for (let pos = buf.length - 22; pos >= minOffset; pos--) {
    if (buf.readUInt32LE(pos) === SIG_EOCD) {
      const commentLen = buf.readUInt16LE(pos + 20);
      if (pos + 22 + commentLen === buf.length) {
        return pos;
      }
    }
  }
  // Secondary scan if trailing bytes exist
  for (let pos = buf.length - 22; pos >= minOffset; pos--) {
    if (buf.readUInt32LE(pos) === SIG_EOCD) {
      return pos;
    }
  }
  return -1;
}

/**
 * Creates a standard ZIP archive buffer with UTF-8 filenames.
 * @param {Array<{name: string, data?: Buffer|string, isDir?: boolean, mtime?: Date, storeOnly?: boolean}>} entries
 * @param {{ compressionLevel?: number }} [options]
 * @returns {Buffer}
 */
function createZipBuffer(entries, options = {}) {
  const compressionLevel = Number.isInteger(options.compressionLevel)
    ? Math.max(0, Math.min(9, options.compressionLevel))
    : 6;
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  let count = 0;

  for (const entry of entries || []) {
    const { normalized, isDir } = sanitizeZipEntryPath(entry.name);
    if (!normalized) continue;

    const entryIsDir = Boolean(entry.isDir) || isDir;
    const finalName = entryIsDir ? (normalized.endsWith('/') ? normalized : `${normalized}/`) : normalized;
    const nameBuf = Buffer.from(finalName, 'utf8');
    const rawData = entryIsDir
      ? Buffer.alloc(0)
      : (Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(String(entry.data ?? ''), 'utf8'));

    const checksum = crc32(rawData);
    const { dosTime, dosDate } = toDosTimeDate(entry.mtime instanceof Date ? entry.mtime : new Date());

    let method = 0;
    let payload = rawData;
    if (!entryIsDir && compressionLevel > 0 && !entry.storeOnly && rawData.length > 64 && !ALREADY_COMPRESSED_EXT_RE.test(finalName)) {
      const deflated = zlib.deflateRawSync(rawData, { level: compressionLevel });
      if (deflated.length < rawData.length) {
        method = 8;
        payload = deflated;
      }
    }

    // Local File Header (30 bytes + name)
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(SIG_LOCAL_FILE, 0);
    localHeader.writeUInt16LE(20, 4); // version needed 2.0
    localHeader.writeUInt16LE(FLAG_UTF8, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(rawData.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // extra len

    localParts.push(localHeader, nameBuf, payload);

    // Central Directory Header (46 bytes + name)
    const cdHeader = Buffer.alloc(46);
    cdHeader.writeUInt32LE(SIG_CENTRAL_DIR, 0);
    cdHeader.writeUInt16LE(20, 4); // version made by
    cdHeader.writeUInt16LE(20, 6); // version needed
    cdHeader.writeUInt16LE(FLAG_UTF8, 8);
    cdHeader.writeUInt16LE(method, 10);
    cdHeader.writeUInt16LE(dosTime, 12);
    cdHeader.writeUInt16LE(dosDate, 14);
    cdHeader.writeUInt32LE(checksum, 16);
    cdHeader.writeUInt32LE(payload.length, 20);
    cdHeader.writeUInt32LE(rawData.length, 24);
    cdHeader.writeUInt16LE(nameBuf.length, 28);
    cdHeader.writeUInt16LE(0, 30); // extra len
    cdHeader.writeUInt16LE(0, 32); // comment len
    cdHeader.writeUInt16LE(0, 34); // disk number start
    cdHeader.writeUInt16LE(0, 36); // internal attrs
    cdHeader.writeUInt32LE(entryIsDir ? 0x10 : 0x20, 38); // external attrs
    cdHeader.writeUInt32LE(offset, 42);

    centralParts.push(cdHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + payload.length;
    count++;
  }

  const centralDirBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(SIG_EOCD, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(count, 8);
  eocd.writeUInt16LE(count, 10);
  eocd.writeUInt32LE(centralDirBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDirBuf, eocd]);
}

/**
 * Safely reads & validates all entries from a ZIP buffer.
 * Throws on Zip Slip, corrupted ZIP structure, or bomb limits.
 * Individual corrupted/unreadable file payloads can be reported via `corrupt: true` when `tolerant: true`.
 */
function readZipEntries(rawBuffer, options = {}) {
  const buf = Buffer.isBuffer(rawBuffer) ? rawBuffer : Buffer.from(rawBuffer || []);
  if (!isZipBuffer(buf)) {
    throw new Error('الملف المرفوع ليس أرشيف ZIP صالحاً.');
  }

  const maxEntries = options.maxEntries || DEFAULT_MAX_ENTRIES;
  const maxEntryBytes = options.maxEntryBytes || DEFAULT_MAX_ENTRY_BYTES;
  const maxTotalBytes = options.maxTotalBytes || DEFAULT_MAX_TOTAL_BYTES;
  const tolerant = options.tolerant !== false;

  const eocdPos = findEocdOffset(buf);
  if (eocdPos < 0) {
    throw new Error('ملف ZIP تالف أو غير مكتمل (تعذر العثور على الفهرس المركزي EOCD).');
  }

  const totalEntries = buf.readUInt16LE(eocdPos + 10);
  const cdSize = buf.readUInt32LE(eocdPos + 12);
  const cdOffset = buf.readUInt32LE(eocdPos + 16);

  if (totalEntries > maxEntries) {
    throw new Error(`أرشيف ZIP يحتوي على عدد كبير جداً من الملفات (${totalEntries} > ${maxEntries}).`);
  }
  if (cdOffset + cdSize > buf.length) {
    throw new Error('فهرس ملف ZIP خارج حدود الملف (أرشيف تالف أو مبتور).');
  }

  const entries = [];
  let cursor = cdOffset;
  let totalUncompressed = 0;

  for (let i = 0; i < totalEntries; i++) {
    if (cursor + 46 > buf.length || buf.readUInt32LE(cursor) !== SIG_CENTRAL_DIR) {
      throw new Error('بنية الفهرس المركزي في ملف ZIP غير صالحة.');
    }

    const flags = buf.readUInt16LE(cursor + 8);
    const method = buf.readUInt16LE(cursor + 10);
    const expectedCrc = buf.readUInt32LE(cursor + 16);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const uncompressedSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const localHeaderOffset = buf.readUInt32LE(cursor + 42);

    const nameStart = cursor + 46;
    const nameEnd = nameStart + nameLen;
    if (nameEnd > buf.length) {
      throw new Error('اسم ملف مبتور داخل أرشيف ZIP.');
    }

    const rawName = buf.subarray(nameStart, nameEnd).toString('utf8');
    cursor = nameEnd + extraLen + commentLen;

    // Security: Zip Slip check runs on EVERY entry before extraction
    const { normalized, isDir } = sanitizeZipEntryPath(rawName);
    if (!normalized || isDir) {
      entries.push({
        name: normalized,
        isDir: true,
        data: Buffer.alloc(0),
        size: 0,
        corrupt: false
      });
      continue;
    }

    if (uncompressedSize > maxEntryBytes) {
      throw new Error(`حجم الملف «${normalized}» داخل ZIP يتجاوز الحد المسموح.`);
    }
    totalUncompressed += uncompressedSize;
    if (totalUncompressed > maxTotalBytes) {
      throw new Error('إجمالي الحجم بعد فك ضغط أرشيف ZIP يتجاوز الحد الأمني المسموح.');
    }

    if ((flags & 0x01) !== 0) {
      if (!tolerant) {
        throw new Error(`الملف «${normalized}» مشفر بكلمة مرور داخل الأرشيف.`);
      }
      entries.push({
        name: normalized,
        isDir: false,
        data: Buffer.alloc(0),
        size: 0,
        corrupt: true,
        error: 'encrypted'
      });
      continue;
    }

    if (localHeaderOffset + 30 > buf.length || buf.readUInt32LE(localHeaderOffset) !== SIG_LOCAL_FILE) {
      if (!tolerant) throw new Error(`ترويسة الملف «${normalized}» داخل ZIP غير صالحة.`);
      entries.push({ name: normalized, isDir: false, data: Buffer.alloc(0), size: 0, corrupt: true, error: 'bad_local_header' });
      continue;
    }

    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;

    if (dataEnd > buf.length) {
      if (!tolerant) throw new Error(`بيانات الملف «${normalized}» مبتورة داخل ZIP.`);
      entries.push({ name: normalized, isDir: false, data: Buffer.alloc(0), size: 0, corrupt: true, error: 'truncated' });
      continue;
    }

    const compressedSlice = buf.subarray(dataStart, dataEnd);
    let data = Buffer.alloc(0);
    let corrupt = false;
    let error = null;

    try {
      if (method === 0) {
        data = Buffer.from(compressedSlice);
      } else if (method === 8) {
        data = zlib.inflateRawSync(compressedSlice, { maxOutputLength: maxEntryBytes });
      } else {
        throw new Error(`طريقة ضغط غير مدعومة (${method})`);
      }

      if (data.length > maxEntryBytes) {
        throw new Error('تجاوز حجم الملف الحد الأقصى بعد فك الضغط');
      }

      // Check CRC32 when non-zero data is present
      if (data.length > 0 && expectedCrc !== 0 && crc32(data) !== expectedCrc) {
        corrupt = true;
        error = 'crc_mismatch';
      }
    } catch (err) {
      if (!tolerant) {
        throw new Error(`تعذر فك ضغط الملف «${normalized}»: ${err.message}`);
      }
      corrupt = true;
      error = err.message;
      data = Buffer.alloc(0);
    }

    entries.push({
      name: normalized,
      isDir: false,
      data,
      size: data.length,
      corrupt,
      error
    });
  }

  return entries;
}

async function readZipEntriesAsync(buffer, opts = {}) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || []);
  const maxEntries = opts.maxEntries || DEFAULT_MAX_ENTRIES;
  const maxEntryBytes = opts.maxEntryBytes || DEFAULT_MAX_ENTRY_BYTES;
  const maxTotalBytes = opts.maxTotalBytes || DEFAULT_MAX_TOTAL_BYTES;
  const tolerant = Boolean(opts.tolerant);
  const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : null;

  if (buf.length < 22) {
    throw new Error('ملف ZIP تالف أو غير مكتمل (الحجم أصغر من الترويسة المطلوبة).');
  }

  let eocdOffset = -1;
  const searchStart = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= searchStart; i--) {
    if (buf.readUInt32LE(i) === SIG_EOCD) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new Error('الملف ليس أرشيف ZIP صالحاً (لم يتم العثور على سجل الفهرس المركزي).');
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);

  if (totalEntries > maxEntries) {
    throw new Error(`أرشيف ZIP يحتوي على عدد كبير جداً من الملفات (${totalEntries} > ${maxEntries}).`);
  }
  if (cdOffset + cdSize > buf.length) {
    throw new Error('فهرس ملف ZIP خارج حدود الملف (أرشيف تالف أو مبتور).');
  }

  const entries = [];
  let cursor = cdOffset;
  let totalUncompressed = 0;

  for (let i = 0; i < totalEntries; i++) {
    if (cursor + 46 > buf.length || buf.readUInt32LE(cursor) !== SIG_CENTRAL_DIR) {
      throw new Error('بنية الفهرس المركزي في ملف ZIP غير صالحة.');
    }

    const flags = buf.readUInt16LE(cursor + 8);
    const method = buf.readUInt16LE(cursor + 10);
    const expectedCrc = buf.readUInt32LE(cursor + 16);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const uncompressedSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const localHeaderOffset = buf.readUInt32LE(cursor + 42);

    const nameStart = cursor + 46;
    const nameEnd = nameStart + nameLen;
    if (nameEnd > buf.length) {
      throw new Error('اسم ملف مبتور داخل أرشيف ZIP.');
    }

    const rawName = buf.subarray(nameStart, nameEnd).toString('utf8');
    cursor = nameEnd + extraLen + commentLen;

    const { normalized, isDir } = sanitizeZipEntryPath(rawName);
    if (!normalized || isDir) {
      entries.push({
        name: normalized,
        isDir: true,
        data: Buffer.alloc(0),
        size: 0,
        corrupt: false
      });
      continue;
    }

    if (uncompressedSize > maxEntryBytes) {
      throw new Error(`حجم الملف «${normalized}» داخل ZIP يتجاوز الحد المسموح.`);
    }
    totalUncompressed += uncompressedSize;
    if (totalUncompressed > maxTotalBytes) {
      throw new Error('إجمالي الحجم بعد فك ضغط أرشيف ZIP يتجاوز الحد الأمني المسموح.');
    }

    if ((flags & 0x01) !== 0) {
      if (!tolerant) {
        throw new Error(`الملف «${normalized}» مشفر بكلمة مرور داخل الأرشيف.`);
      }
      entries.push({
        name: normalized,
        isDir: false,
        data: Buffer.alloc(0),
        size: 0,
        corrupt: true,
        error: 'encrypted'
      });
      continue;
    }

    if (localHeaderOffset + 30 > buf.length || buf.readUInt32LE(localHeaderOffset) !== SIG_LOCAL_FILE) {
      if (!tolerant) throw new Error(`ترويسة الملف «${normalized}» داخل ZIP غير صالحة.`);
      entries.push({ name: normalized, isDir: false, data: Buffer.alloc(0), size: 0, corrupt: true, error: 'bad_local_header' });
      continue;
    }

    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;

    if (dataEnd > buf.length) {
      if (!tolerant) throw new Error(`بيانات الملف «${normalized}» مبتورة داخل ZIP.`);
      entries.push({ name: normalized, isDir: false, data: Buffer.alloc(0), size: 0, corrupt: true, error: 'truncated' });
      continue;
    }

    const compressedSlice = buf.subarray(dataStart, dataEnd);
    let data = Buffer.alloc(0);
    let corrupt = false;
    let error = null;

    try {
      if (method === 0) {
        data = Buffer.from(compressedSlice);
      } else if (method === 8) {
        data = await inflateRawAsync(compressedSlice, { maxOutputLength: maxEntryBytes });
      } else {
        throw new Error(`طريقة ضغط غير مدعومة (${method})`);
      }

      if (data.length > maxEntryBytes) {
        throw new Error('تجاوز حجم الملف الحد الأقصى بعد فك الضغط');
      }

      if (data.length > 0 && expectedCrc !== 0 && crc32(data) !== expectedCrc) {
        corrupt = true;
        error = 'crc_mismatch';
      }
    } catch (err) {
      if (!tolerant) {
        throw new Error(`تعذر فك ضغط الملف «${normalized}»: ${err.message}`);
      }
      corrupt = true;
      error = err.message;
      data = Buffer.alloc(0);
    }

    entries.push({
      name: normalized,
      isDir: false,
      data,
      size: data.length,
      corrupt,
      error
    });

    if (onProgress && ((i + 1) % 8 === 0 || i + 1 === totalEntries)) {
      onProgress({ processed: i + 1, total: totalEntries, currentFile: normalized });
    }
    if ((i + 1) % 4 === 0) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  }

  return entries;
}

/**
 * Inspects a ZIP buffer's Central Directory ONLY without inflating any entry payloads.
 * Validates EOCD, Zip Slip paths, entry limits, and total uncompressed size up front.
 */
function inspectZipDirectory(rawBuffer, opts = {}) {
  const buf = Buffer.isBuffer(rawBuffer) ? rawBuffer : Buffer.from(rawBuffer || []);
  if (!isZipBuffer(buf)) {
    throw new Error('الملف المرفوع ليس أرشيف ZIP صالحاً.');
  }

  const maxEntries = opts.maxEntries || DEFAULT_MAX_ENTRIES;
  const maxEntryBytes = opts.maxEntryBytes || DEFAULT_MAX_ENTRY_BYTES;
  const maxTotalBytes = opts.maxTotalBytes || DEFAULT_MAX_TOTAL_BYTES;
  const tolerant = opts.tolerant !== false;

  const eocdPos = findEocdOffset(buf);
  if (eocdPos < 0) {
    throw new Error('ملف ZIP تالف أو غير مكتمل (تعذر العثور على الفهرس المركزي EOCD).');
  }

  const totalEntries = buf.readUInt16LE(eocdPos + 10);
  const cdSize = buf.readUInt32LE(eocdPos + 12);
  const cdOffset = buf.readUInt32LE(eocdPos + 16);

  if (totalEntries > maxEntries) {
    throw new Error(`أرشيف ZIP يحتوي على عدد كبير جداً من الملفات (${totalEntries} > ${maxEntries}).`);
  }
  if (cdOffset + cdSize > buf.length) {
    throw new Error('فهرس ملف ZIP خارج حدود الملف (أرشيف تالف أو مبتور).');
  }

  const entries = [];
  let cursor = cdOffset;
  let totalUncompressedBytes = 0;
  let totalCompressedBytes = 0;

  for (let i = 0; i < totalEntries; i++) {
    if (cursor + 46 > buf.length || buf.readUInt32LE(cursor) !== SIG_CENTRAL_DIR) {
      throw new Error('بنية الفهرس المركزي في ملف ZIP غير صالحة.');
    }

    const flags = buf.readUInt16LE(cursor + 8);
    const method = buf.readUInt16LE(cursor + 10);
    const expectedCrc = buf.readUInt32LE(cursor + 16);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const uncompressedSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const localHeaderOffset = buf.readUInt32LE(cursor + 42);

    const nameStart = cursor + 46;
    const nameEnd = nameStart + nameLen;
    if (nameEnd > buf.length) {
      throw new Error('اسم ملف مبتور داخل أرشيف ZIP.');
    }

    const rawName = buf.subarray(nameStart, nameEnd).toString('utf8');
    cursor = nameEnd + extraLen + commentLen;

    const { normalized, isDir } = sanitizeZipEntryPath(rawName);
    if (!normalized || isDir) {
      entries.push({
        name: normalized,
        isDir: true,
        method: 0,
        flags: 0,
        expectedCrc: 0,
        compressedSize: 0,
        uncompressedSize: 0,
        dataStart: 0,
        dataEnd: 0,
        corrupt: false,
        error: null
      });
      continue;
    }

    if (uncompressedSize > maxEntryBytes) {
      throw new Error(`حجم الملف «${normalized}» داخل ZIP يتجاوز الحد المسموح.`);
    }
    totalUncompressedBytes += uncompressedSize;
    totalCompressedBytes += compressedSize;
    if (totalUncompressedBytes > maxTotalBytes) {
      throw new Error('إجمالي الحجم بعد فك ضغط أرشيف ZIP يتجاوز الحد الأمني المسموح.');
    }

    if ((flags & 0x01) !== 0) {
      if (!tolerant) {
        throw new Error(`الملف «${normalized}» مشفر بكلمة مرور داخل الأرشيف.`);
      }
      entries.push({
        name: normalized,
        isDir: false,
        method,
        flags,
        expectedCrc,
        compressedSize,
        uncompressedSize,
        dataStart: 0,
        dataEnd: 0,
        corrupt: true,
        error: 'encrypted'
      });
      continue;
    }

    if (localHeaderOffset + 30 > buf.length || buf.readUInt32LE(localHeaderOffset) !== SIG_LOCAL_FILE) {
      if (!tolerant) throw new Error(`ترويسة الملف «${normalized}» داخل ZIP غير صالحة.`);
      entries.push({
        name: normalized,
        isDir: false,
        method,
        flags,
        expectedCrc,
        compressedSize,
        uncompressedSize,
        dataStart: 0,
        dataEnd: 0,
        corrupt: true,
        error: 'bad_local_header'
      });
      continue;
    }

    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;

    if (dataEnd > buf.length) {
      if (!tolerant) throw new Error(`بيانات الملف «${normalized}» مبتورة داخل ZIP.`);
      entries.push({
        name: normalized,
        isDir: false,
        method,
        flags,
        expectedCrc,
        compressedSize,
        uncompressedSize,
        dataStart,
        dataEnd,
        corrupt: true,
        error: 'truncated'
      });
      continue;
    }

    entries.push({
      name: normalized,
      isDir: false,
      method,
      flags,
      expectedCrc,
      compressedSize,
      uncompressedSize,
      dataStart,
      dataEnd,
      corrupt: false,
      error: null
    });
  }

  return {
    entries,
    totalEntries,
    totalUncompressedBytes,
    totalCompressedBytes
  };
}

/**
 * Extracts a single entry from a ZIP buffer asynchronously using metadata returned by `inspectZipDirectory`.
 * Allows streaming entry-by-entry restore without inflating all archive files into memory simultaneously.
 */
async function extractZipEntryBufferAsync(rawBuffer, entryMeta, opts = {}) {
  if (!entryMeta || entryMeta.isDir) {
    return { name: entryMeta ? entryMeta.name : '', isDir: true, data: Buffer.alloc(0), size: 0, corrupt: false, error: null };
  }
  const tolerant = opts.tolerant !== false;
  const maxEntryBytes = opts.maxEntryBytes || DEFAULT_MAX_ENTRY_BYTES;

  if (entryMeta.corrupt) {
    if (!tolerant) {
      throw new Error(`الملف «${entryMeta.name}» تالف داخل الأرشيف (${entryMeta.error || 'corrupt'}).`);
    }
    return {
      name: entryMeta.name,
      isDir: false,
      data: Buffer.alloc(0),
      size: 0,
      corrupt: true,
      error: entryMeta.error || 'corrupt'
    };
  }

  const buf = Buffer.isBuffer(rawBuffer) ? rawBuffer : Buffer.from(rawBuffer || []);
  const compressedSlice = buf.subarray(entryMeta.dataStart, entryMeta.dataEnd);
  let data = Buffer.alloc(0);
  let corrupt = false;
  let error = null;

  try {
    if (entryMeta.method === 0) {
      data = Buffer.from(compressedSlice);
    } else if (entryMeta.method === 8) {
      data = await inflateRawAsync(compressedSlice, { maxOutputLength: maxEntryBytes });
    } else {
      throw new Error(`طريقة ضغط غير مدعومة (${entryMeta.method})`);
    }

    if (data.length > maxEntryBytes) {
      throw new Error('تجاوز حجم الملف الحد الأقصى بعد فك الضغط');
    }

    if (data.length > 0 && entryMeta.expectedCrc !== 0 && crc32(data) !== entryMeta.expectedCrc) {
      corrupt = true;
      error = 'crc_mismatch';
    }
  } catch (err) {
    if (!tolerant) {
      throw new Error(`تعذر فك ضغط الملف «${entryMeta.name}»: ${err.message}`);
    }
    corrupt = true;
    error = err.message;
    data = Buffer.alloc(0);
  }

  return {
    name: entryMeta.name,
    isDir: false,
    data,
    size: data.length,
    corrupt,
    error
  };
}

function resolveInsideStagingDir(stagingRoot, entryName) {
  const { normalized, isDir } = sanitizeZipEntryPath(entryName);
  if (!normalized) return { destPath: '', normalized: '', isDir: true };
  const cleanRel = isDir ? normalized.replace(/\/+$/, '') : normalized;
  const resolvedRoot = path.resolve(stagingRoot);
  const destPath = path.resolve(resolvedRoot, ...cleanRel.split('/'));
  const rel = path.relative(resolvedRoot, destPath);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`تم رفض الأرشيف: مسار غير آمن خارج مجلد الاستخراج (${entryName}).`);
  }
  return { destPath, normalized, isDir };
}

/**
 * Streams a single ZIP entry directly to disk (with CRC-32 + maxOutputLength checks)
 * without keeping full decompressed payloads buffered in memory.
 */
async function extractZipEntryToFileStreaming(rawBuffer, entryMeta, destPath, opts = {}) {
  const tolerant = opts.tolerant !== false;
  const maxEntryBytes = opts.maxEntryBytes || DEFAULT_MAX_ENTRY_BYTES;
  const buf = Buffer.isBuffer(rawBuffer) ? rawBuffer : Buffer.from(rawBuffer || []);

  if (!entryMeta || entryMeta.isDir) {
    return { name: entryMeta ? entryMeta.name : '', destPath, size: 0, corrupt: false, error: null };
  }
  if (entryMeta.corrupt) {
    if (!tolerant) {
      throw new Error(`الملف «${entryMeta.name}» تالف داخل الأرشيف (${entryMeta.error || 'corrupt'}).`);
    }
    return { name: entryMeta.name, destPath, size: 0, corrupt: true, error: entryMeta.error || 'corrupt' };
  }

  await fs.promises.mkdir(path.dirname(destPath), { recursive: true });
  const compressedSlice = buf.subarray(entryMeta.dataStart, entryMeta.dataEnd);

  let writtenBytes = 0;
  let runningCrc = 0xffffffff;
  const crcMeter = new Transform({
    transform(chunk, _enc, cb) {
      writtenBytes += chunk.length;
      if (writtenBytes > maxEntryBytes) {
        cb(new Error('تجاوز حجم الملف الحد الأقصى بعد فك الضغط'));
        return;
      }
      runningCrc = updateCrc32(runningCrc, chunk);
      cb(null, chunk);
    }
  });

  // Chunked readable over the compressed slice so backpressure yields cleanly to the event loop
  const CHUNK_SIZE = 64 * 1024;
  let offset = 0;
  const sourceStream = new Readable({
    read() {
      if (offset >= compressedSlice.length) {
        this.push(null);
        return;
      }
      const end = Math.min(offset + CHUNK_SIZE, compressedSlice.length);
      const part = compressedSlice.subarray(offset, end);
      offset = end;
      this.push(part);
    }
  });

  try {
    const ws = fs.createWriteStream(destPath);
    if (entryMeta.method === 0) {
      await pipeline(sourceStream, crcMeter, ws);
    } else if (entryMeta.method === 8) {
      const inflate = zlib.createInflateRaw({ maxOutputLength: maxEntryBytes });
      await pipeline(sourceStream, inflate, crcMeter, ws);
    } else {
      ws.destroy();
      throw new Error(`طريقة ضغط غير مدعومة (${entryMeta.method})`);
    }

    const finalCrc = (runningCrc ^ 0xffffffff) >>> 0;
    if (writtenBytes > 0 && entryMeta.expectedCrc !== 0 && finalCrc !== entryMeta.expectedCrc) {
      try { await fs.promises.unlink(destPath); } catch (_e) { /* ignore */ }
      if (!tolerant) {
        throw new Error(`تلف في التحقق من CRC للملف «${entryMeta.name}».`);
      }
      return { name: entryMeta.name, destPath: '', size: 0, corrupt: true, error: 'crc_mismatch' };
    }

    return { name: entryMeta.name, destPath, size: writtenBytes, corrupt: false, error: null };
  } catch (err) {
    try { await fs.promises.unlink(destPath); } catch (_e) { /* ignore */ }
    if (!tolerant) {
      throw new Error(`تعذر فك ضغط الملف «${entryMeta.name}»: ${err.message}`);
    }
    return { name: entryMeta.name, destPath: '', size: 0, corrupt: true, error: err.message };
  }
}

/**
 * Inspects a ZIP archive and stream-extracts all matching entries to an isolated temporary staging directory.
 * Accepts either a Buffer or a file path on disk.
 */
async function extractZipToTempDirStreaming(source, stagingDir, opts = {}) {
  const buf = Buffer.isBuffer(source)
    ? source
    : (typeof source === 'string' ? await fs.promises.readFile(source) : Buffer.from(source || []));
  const inspected = inspectZipDirectory(buf, opts);
  const dirEntries = inspected.entries || [];
  if (dirEntries.length === 0) {
    throw new Error('أرشيف ZIP فارغ ولا يحتوي على بيانات للاستعادة.');
  }

  const resolvedStaging = path.resolve(stagingDir);
  await fs.promises.mkdir(resolvedStaging, { recursive: true });

  const filterFn = typeof opts.filter === 'function' ? opts.filter : null;
  const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : null;
  const checkAbort = typeof opts.checkAbort === 'function' ? opts.checkAbort : null;

  const stagedEntries = [];
  let extractedCount = 0;
  let skippedCount = 0;
  const totalEntries = dirEntries.length;

  for (let i = 0; i < totalEntries; i++) {
    if (checkAbort) checkAbort();
    const meta = dirEntries[i];
    if (meta.isDir) {
      continue;
    }
    if (filterFn && !filterFn(meta)) {
      continue;
    }
    const { destPath } = resolveInsideStagingDir(resolvedStaging, meta.name);
    if (!destPath) {
      skippedCount++;
      continue;
    }
    const res = await extractZipEntryToFileStreaming(buf, meta, destPath, {
      tolerant: opts.tolerant !== false,
      maxEntryBytes: opts.maxEntryBytes
    });
    if (res.corrupt || !res.destPath) {
      skippedCount++;
      stagedEntries.push({
        name: meta.name,
        stagedPath: '',
        size: 0,
        corrupt: true,
        error: res.error || 'corrupt'
      });
    } else {
      extractedCount++;
      stagedEntries.push({
        name: meta.name,
        stagedPath: res.destPath,
        size: res.size,
        corrupt: false,
        error: null
      });
    }

    if (onProgress && ((i + 1) % 4 === 0 || i + 1 === totalEntries)) {
      onProgress({
        processed: i + 1,
        total: totalEntries,
        extractedCount,
        currentFile: meta.name
      });
    }
    if ((i + 1) % 6 === 0) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  }

  return {
    stagingDir: resolvedStaging,
    entries: stagedEntries,
    totalEntries,
    totalUncompressedBytes: inspected.totalUncompressedBytes,
    extractedCount,
    skippedCount
  };
}

module.exports = {
  crc32,
  isZipBuffer,
  sanitizeZipEntryPath,
  createZipBuffer,
  readZipEntries,
  readZipEntriesAsync,
  inspectZipDirectory,
  extractZipEntryBufferAsync,
  extractZipEntryToFileStreaming,
  extractZipToTempDirStreaming
};
