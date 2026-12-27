'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const dns = require('dns');
const net = require('net');
const { URL } = require('url');

const DEFAULT_TIMEOUT_MS = 6500;
const MAX_IMAGE_BYTES = 6 * 1024 * 1024;
const MAX_JSON_BYTES = 1.5 * 1024 * 1024;
const MAX_HTML_BYTES = 512 * 1024;
const MAX_REDIRECTS = 3;
const USER_AGENT = 'AlkamelStrahaPosterFetcher/2.1 (Local LAN Media Server)';

const RELEASE_NOISE_RE = new RegExp(
  '(?:^|[\\s._\\-\\(\\)\\[\\]{}])(' +
    [
      '2160p', '1080p', '720p', '480p', '360p', '4k', '8k', 'uhd', 'fhd', 'hd', 'sd',
      'web-?dl', 'web-?rip', 'blu-?ray', 'brrip', 'bdrip', 'hdrip', 'hdtv', 'dvdrip',
      'hdcam', 'camrip', 'cam', 'ts', 'telesync', 'remux', 'proper', 'repack',
      'x264', 'x265', 'h\\.?264', 'h\\.?265', 'hevc', 'avc', 'xvid', 'divx', '10bit', '8bit',
      'aac(?:2\\.0|5\\.1)?', 'ac3', 'ddp?5\\.1', 'dts', 'atmos', 'mp3',
      'extended', 'unrated', 'directors?\\s*cut', 'theatrical', 'dual\\s*audio', 'multi',
      'subbed', 'dubbed', 'arabic', 'eng', 'sub',
      'arabseed', 'egybest', 'mycima', 'wecima', 'akwam', 'cima4u', 'cimaclub', 'faselhd',
      'shahid', 'netflix', 'mbc', 'osn', 'watchit', 'yts', 'rarbg', 'yify', 'ettv',
      's\\d{1,2}e\\d{1,3}', 's\\d{1,2}', 'season\\s*\\d{1,2}', 'part\\s*\\d{1,2}', 'ep(?:isode)?\\s*\\d{1,3}'
    ].join('|') +
    ')(?=$|[\\s._\\-\\(\\)\\[\\]{}])',
  'gi'
);

const ARABIC_NOISE_RE = new RegExp(
  '(?:^|\\s)(' +
    [
      'مترجم(?:ة|ه)?', 'مدبلج(?:ة|ه)?', 'كامل(?:ة|ه)?',
      'اون\\s*لاين', 'أون\\s*لاين', 'اونلاين', 'أونلاين',
      'حصري(?:ا|اً)?', 'جود(?:ة|ه)\\s*عالي(?:ة|ه)', 'نسخ(?:ة|ه)\\s*اصلي(?:ة|ه)', 'نسخ(?:ة|ه)\\s*أصلي(?:ة|ه)',
      'بدون\\s*حذف', 'مشاهد(?:ة|ه)', 'تحميل', 'مباشر', 'مجان(?:ا|اً)', 'فائق(?:ة|ه)',
      'الموسم\\s*(?:الاول|الأول|الثاني|الثالث|الرابع|الخامس|السادس|السابع|الثامن|التاسع|العاشر|\\d+)',
      'الجزء\\s*(?:الاول|الأول|الثاني|الثالث|الرابع|الخامس|السادس|\\d+)',
      'الحلق(?:ة|ه)\\s*\\d+', 'حلق(?:ة|ه)\\s*\\d+', 'حلقات'
    ].join('|') +
    ')(?=$|\\s)',
  'gi'
);

const MEDIA_PREFIX_RE = /^(?:فيلم|فلم|افلام|أفلام|مسلسل|مسلسلات|انمي|أنمي|كرتون|برنامج|برامج|وثائقي|movie|film|series)\s+/i;
const VIDEO_EXT_RE = /\.(?:mp4|mkv|avi|mov|wmv|flv|webm|m4v|ts|mpg|mpeg|3gp)$/i;
const TRAILING_WEAK_TOKENS = new Set([
  'the', 'of', 'and', 'in', 'on', 'at', 'to', 'for', 'a', 'an', 'part', 'vol', 'vs', 'with',
  'في', 'من', 'على', 'عن', 'و', 'الجزء', 'الموسم'
]);

function normalizeSpaces(str) {
  return String(str || '').replace(/\s+/g, ' ').trim();
}

function cleanSingleSegment(raw) {
  let s = String(raw || '').replace(VIDEO_EXT_RE, '');
  const withoutBrackets = s.replace(/[\(\[\{【《][^)\]\}】》]{0,80}[\)\]\}】》]/g, ' ');
  s = normalizeSpaces(withoutBrackets).length >= 2 ? withoutBrackets : s.replace(/[\(\[\{【《\)\]\}】》]/g, ' ');
  s = s.replace(/(?:^|[\s._\-])(?:19\d{2}|20\d{2})(?=$|[\s._\-])/g, ' ');
  s = s.replace(RELEASE_NOISE_RE, ' ');
  s = s.replace(ARABIC_NOISE_RE, ' ');
  s = s.replace(/[_\.\-\|\/\\:;~!?*#@+=,"'`«»•·]+/g, ' ');
  s = normalizeSpaces(s);
  s = s.replace(RELEASE_NOISE_RE, ' ');
  s = s.replace(ARABIC_NOISE_RE, ' ');
  s = normalizeSpaces(s);
  return normalizeSpaces(s.replace(MEDIA_PREFIX_RE, ''));
}

function trimWeakTrailingWords(words) {
  const arr = [...words];
  while (arr.length > 2 && TRAILING_WEAK_TOKENS.has(arr[arr.length - 1].toLowerCase())) {
    arr.pop();
  }
  return arr;
}

/**
 * Build ordered multi-stage fallback search plan:
 * - Stage 1: Full cleaned title + year (if year exists)
 * - Stage 2: Full cleaned title without year (+ distinct Latin/Arabic extract)
 * - Stage 3: Progressively shortened core prefix (subtitle prefix, first 3 words, first 2 words)
 *   for long titles (> 2 words), e.g. "Agent Shaan Elite Pursuit (2026)" -> "Agent Shaan"
 */
function buildProgressiveSearchStages(cleaned) {
  const stages = [];
  const seen = new Set();
  const pushStage = (stageNum, kind, query, year = null) => {
    const q = normalizeSpaces(query);
    if (q.length < 2) return;
    const y = Number.isInteger(year) ? year : null;
    const key = `${stageNum}:${kind}:${q.toLowerCase()}:${y || ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    stages.push({
      stage: stageNum,
      kind,
      query: q,
      year: y,
      queryWithYear: y ? `${q} ${y}` : q
    });
  };

  const primary = cleaned.coreTitle || cleaned.cleanTitle;
  if (!primary) return stages;

  // Stage 1: Full cleaned title + year (when year exists)
  if (cleaned.year) {
    pushStage(1, 'full_with_year', primary, cleaned.year);
  }

  // Stage 2: Full cleaned title without year (+ distinct alternate script/clean title)
  pushStage(2, 'full_no_year', primary, null);
  if (cleaned.cleanTitle && cleaned.cleanTitle.toLowerCase() !== primary.toLowerCase()) {
    pushStage(2, 'full_no_year', cleaned.cleanTitle, null);
  }
  if (cleaned.latinTitle && cleaned.latinTitle.length >= 2 && /[a-zA-Z]{2,}/.test(cleaned.latinTitle) && cleaned.latinTitle.toLowerCase() !== primary.toLowerCase()) {
    pushStage(2, 'full_no_year', cleaned.latinTitle, null);
  }
  if (cleaned.arabicTitle && cleaned.arabicTitle.length >= 2 && cleaned.arabicTitle.toLowerCase() !== primary.toLowerCase()) {
    pushStage(2, 'full_no_year', cleaned.arabicTitle, null);
  }

  // Stage 3: Shortened core prefix (for titles with subtitles or > 2 words)
  const shortList = Array.isArray(cleaned.shortQueries) ? cleaned.shortQueries : [];
  for (const sq of shortList) {
    if (sq.toLowerCase() === primary.toLowerCase()) continue;
    pushStage(3, 'shortened_prefix', sq, null);
  }

  return stages;
}

/**
 * Clean movie/series title for accurate online poster search:
 * - Removes file extensions, years (e.g. 2026), brackets, symbols, quality/rip tags, and Arabic qualifiers.
 * - Generates short prefix fallbacks (e.g. "Agent Shaan Elite Pursuit" -> ["Agent Shaan Elite", "Agent Shaan"])
 *   and a complete multi-stage search plan.
 */
function cleanMediaTitleForPosterSearch(rawTitle) {
  const original = String(rawTitle || '').trim();
  if (!original) {
    return {
      original: '',
      cleanTitle: '',
      coreTitle: '',
      latinTitle: '',
      arabicTitle: '',
      subtitlePrefix: '',
      year: null,
      queries: [],
      shortQueries: [],
      stages: []
    };
  }

  let s = original.replace(VIDEO_EXT_RE, '');

  const yearMatch = s.match(/(?:^|[\s._\-\(\[\{])((?:19|20)\d{2})(?=$|[\s._\-\)\]\}])/);
  const year = yearMatch ? Number.parseInt(yearMatch[1], 10) : null;

  // Detect explicit subtitle separator before cleaning (e.g. "Agent Shaan: Elite Pursuit" or "Title - Subtitle")
  let subtitlePrefix = '';
  const subSplit = s.match(/^([^:–—\-]{3,60}?)(?:\s*[:–—]\s*|\s+-\s+)(.+)$/);
  if (subSplit && subSplit[1]) {
    const cleanedPref = cleanSingleSegment(subSplit[1]);
    if (cleanedPref.length >= 3) subtitlePrefix = cleanedPref;
  }

  // Strip bracketed segments first (unless stripping removes everything)
  const withoutBrackets = s.replace(/[\(\[\{【《][^)\]\}】》]{0,80}[\)\]\}】》]/g, ' ');
  s = normalizeSpaces(withoutBrackets).length >= 2 ? withoutBrackets : s.replace(/[\(\[\{【《\)\]\}】》]/g, ' ');

  // Remove years like 1999, 2024, 2026
  s = s.replace(/(?:^|[\s._\-])(?:19\d{2}|20\d{2})(?=$|[\s._\-])/g, ' ');

  // Remove release quality tags and Arabic qualifiers
  s = s.replace(RELEASE_NOISE_RE, ' ');
  s = s.replace(ARABIC_NOISE_RE, ' ');

  // Replace separators and stray symbols with spaces
  s = s.replace(/[_\.\-\|\/\\:;~!?*#@+=,"'`«»•·]+/g, ' ');
  s = normalizeSpaces(s);

  // Run noise stripping a second time in case symbols surrounded a noise token
  s = s.replace(RELEASE_NOISE_RE, ' ');
  s = s.replace(ARABIC_NOISE_RE, ' ');
  s = normalizeSpaces(s);

  if (s.length < 2) {
    s = normalizeSpaces(original.replace(VIDEO_EXT_RE, '').replace(/[_\.\-\|\/\\:;~!?*#@+=,\(\)\[\]\{\}]+/g, ' '));
  }

  const coreTitle = normalizeSpaces(s.replace(MEDIA_PREFIX_RE, '')) || s;
  const cleanTitle = s;

  const latinPart = normalizeSpaces(coreTitle.replace(/[^a-zA-Z0-9\s']/g, ' '));
  const arabicPart = normalizeSpaces(coreTitle.replace(/[^\u0600-\u06FF\s]/g, ' '));

  const candidates = [];
  const pushUnique = (targetArr, q) => {
    const t = normalizeSpaces(q);
    if (t.length < 2) return;
    const key = t.toLowerCase();
    if (!targetArr.some((c) => c.toLowerCase() === key)) {
      targetArr.push(t);
    }
  };

  if (coreTitle) pushUnique(candidates, coreTitle);
  if (cleanTitle && cleanTitle !== coreTitle) pushUnique(candidates, cleanTitle);
  if (latinPart && latinPart.length >= 2 && /[a-zA-Z]{2,}/.test(latinPart)) pushUnique(candidates, latinPart);
  if (arabicPart && arabicPart.length >= 2) pushUnique(candidates, arabicPart);

  // Build progressive shortened queries for multi-word titles (> 2 words)
  const shortQueries = [];
  if (subtitlePrefix && subtitlePrefix.toLowerCase() !== coreTitle.toLowerCase()) {
    pushUnique(shortQueries, subtitlePrefix);
  }
  const coreWords = coreTitle.split(' ').filter(Boolean);
  if (coreWords.length > 2) {
    if (coreWords.length >= 4) {
      const first3 = trimWeakTrailingWords(coreWords.slice(0, 3)).join(' ');
      if (first3.toLowerCase() !== coreTitle.toLowerCase()) pushUnique(shortQueries, first3);
    }
    const first2 = coreWords.slice(0, 2).join(' ');
    if (first2.toLowerCase() !== coreTitle.toLowerCase()) pushUnique(shortQueries, first2);
  }
  // Also shorten Latin extract when mixed Arabic+English title has > 2 Latin words
  const latinWords = latinPart.split(' ').filter(Boolean);
  if (latinWords.length > 2 && latinPart.toLowerCase() !== coreTitle.toLowerCase()) {
    if (latinWords.length >= 4) {
      pushUnique(shortQueries, trimWeakTrailingWords(latinWords.slice(0, 3)).join(' '));
    }
    pushUnique(shortQueries, latinWords.slice(0, 2).join(' '));
  }

  const result = {
    original,
    cleanTitle,
    coreTitle,
    latinTitle: latinPart,
    arabicTitle: arabicPart,
    subtitlePrefix,
    year,
    queries: candidates.slice(0, 4),
    shortQueries: shortQueries.slice(0, 4),
    stages: []
  };
  result.stages = buildProgressiveSearchStages(result);
  return result;
}

/**
 * Parse pixel width & height from PNG, WEBP, or JPEG buffer headers without external libraries.
 * Returns { width: 0, height: 0, orientation: 'unknown' } if headers are minimal/synthetic.
 */
function parseImageDimensions(buffer, ext) {
  const empty = { width: 0, height: 0, aspectRatio: 0, orientation: 'unknown' };
  if (!Buffer.isBuffer(buffer) || buffer.length < 24) return empty;
  let width = 0;
  let height = 0;

  try {
    if (ext === '.png') {
      if (buffer.slice(12, 16).toString('ascii') === 'IHDR') {
        width = buffer.readUInt32BE(16);
        height = buffer.readUInt32BE(20);
      }
    } else if (ext === '.webp') {
      const chunk = buffer.slice(12, 16).toString('ascii');
      if (chunk === 'VP8X' && buffer.length >= 30) {
        width = 1 + buffer.readUIntLE(24, 3);
        height = 1 + buffer.readUIntLE(27, 3);
      } else if (chunk === 'VP8 ' && buffer.length >= 30 && buffer[23] === 0x9d && buffer[24] === 0x01 && buffer[25] === 0x2a) {
        width = buffer.readUInt16LE(26) & 0x3fff;
        height = buffer.readUInt16LE(28) & 0x3fff;
      } else if (chunk === 'VP8L' && buffer.length >= 25 && buffer[20] === 0x2f) {
        const b0 = buffer[21];
        const b1 = buffer[22];
        const b2 = buffer[23];
        const b3 = buffer[24];
        width = 1 + (((b1 & 0x3f) << 8) | b0);
        height = 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6));
      }
    } else if (ext === '.jpg') {
      let offset = 2;
      while (offset + 8 < buffer.length) {
        if (buffer[offset] !== 0xff) {
          offset += 1;
          continue;
        }
        while (offset < buffer.length && buffer[offset] === 0xff) offset += 1;
        if (offset >= buffer.length) break;
        const marker = buffer[offset];
        offset += 1;
        // Standalone markers without length
        if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
          continue;
        }
        if (offset + 2 > buffer.length) break;
        const segLen = buffer.readUInt16BE(offset);
        if (segLen < 2) break;
        // SOF0..SOF3, SOF5..SOF7, SOF9..SOF11, SOF13..SOF15
        const isSof =
          (marker >= 0xc0 && marker <= 0xc3) ||
          (marker >= 0xc5 && marker <= 0xc7) ||
          (marker >= 0xc9 && marker <= 0xcb) ||
          (marker >= 0xcd && marker <= 0xcf);
        if (isSof && offset + 7 <= buffer.length) {
          height = buffer.readUInt16BE(offset + 3);
          width = buffer.readUInt16BE(offset + 5);
          break;
        }
        offset += segLen;
      }
    }
  } catch (_e) {
    return empty;
  }

  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0 || width > 20000 || height > 20000) {
    return empty;
  }
  const aspectRatio = Number((width / height).toFixed(3));
  let orientation = 'square';
  if (height > width * 1.08) orientation = 'portrait';
  else if (width > height * 1.08) orientation = 'landscape';
  return { width, height, aspectRatio, orientation };
}

/**
 * Validate downloaded bytes are a genuine JPG, PNG, or WEBP image via Magic Bytes.
 * Accepts both portrait posters AND landscape/streaming covers (such as Prime Video 624x351),
 * returning parsed dimensions & orientation so callers can prefer portrait when available.
 */
function detectValidPosterImage(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 64) {
    return { ok: false, reason: 'TOO_SMALL_OR_EMPTY' };
  }
  if (buffer.length > MAX_IMAGE_BYTES) {
    return { ok: false, reason: 'IMAGE_TOO_LARGE' };
  }
  let ext = '';
  let mime = '';
  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    ext = '.jpg';
    mime = 'image/jpeg';
  } else if (
    // PNG: 89 50 4E 47 0D 0A 1A 0A
    buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47 &&
    buffer[4] === 0x0d && buffer[5] === 0x0a && buffer[6] === 0x1a && buffer[7] === 0x0a
  ) {
    ext = '.png';
    mime = 'image/png';
  } else if (
    // WEBP: RIFF....WEBP
    buffer.length >= 12 &&
    buffer.slice(0, 4).toString('ascii') === 'RIFF' &&
    buffer.slice(8, 12).toString('ascii') === 'WEBP'
  ) {
    ext = '.webp';
    mime = 'image/webp';
  } else {
    return { ok: false, reason: 'UNSUPPORTED_OR_CORRUPT_IMAGE' };
  }

  const dims = parseImageDimensions(buffer, ext);
  return {
    ok: true,
    ext,
    mime,
    width: dims.width,
    height: dims.height,
    aspectRatio: dims.aspectRatio,
    orientation: dims.orientation
  };
}

function isPrivateOrLocalIp(ip) {
  if (!ip) return true;
  const clean = String(ip).replace(/^::ffff:/i, '');
  if (net.isIPv4(clean)) {
    const parts = clean.split('.').map((n) => Number.parseInt(n, 10));
    if (parts.length !== 4 || parts.some((n) => Number.isNaN(n))) return true;
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a >= 224) return true;
    return false;
  }
  if (net.isIPv6(clean)) {
    const low = clean.toLowerCase();
    if (low === '::1' || low === '::' || low.startsWith('fc') || low.startsWith('fd') || low.startsWith('fe80:')) {
      return true;
    }
    return false;
  }
  return true;
}

async function assertSafeOutboundUrl(rawUrl, { allowLocalhost = false } = {}) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || ''));
  } catch (_e) {
    const err = new Error('INVALID_URL');
    err.code = 'INVALID_URL';
    throw err;
  }
  const proto = parsed.protocol.toLowerCase();
  if (proto !== 'https:' && !(allowLocalhost && proto === 'http:')) {
    const err = new Error('UNSUPPORTED_PROTOCOL');
    err.code = 'UNSUPPORTED_PROTOCOL';
    throw err;
  }
  const host = String(parsed.hostname || '').toLowerCase();
  if (!host) {
    const err = new Error('INVALID_HOST');
    err.code = 'INVALID_HOST';
    throw err;
  }
  if (allowLocalhost && (host === '127.0.0.1' || host === 'localhost' || host === '::1')) {
    return parsed;
  }
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
    const err = new Error('BLOCKED_PRIVATE_HOST');
    err.code = 'BLOCKED_PRIVATE_HOST';
    throw err;
  }
  if (net.isIP(host)) {
    if (isPrivateOrLocalIp(host)) {
      const err = new Error('BLOCKED_PRIVATE_IP');
      err.code = 'BLOCKED_PRIVATE_IP';
      throw err;
    }
    return parsed;
  }
  const resolved = await dns.promises.lookup(host, { all: true });
  if (!Array.isArray(resolved) || resolved.length === 0) {
    const err = new Error('DNS_NOT_FOUND');
    err.code = 'ENOTFOUND';
    throw err;
  }
  for (const rec of resolved) {
    if (isPrivateOrLocalIp(rec.address)) {
      const err = new Error('BLOCKED_PRIVATE_DNS');
      err.code = 'BLOCKED_PRIVATE_DNS';
      throw err;
    }
  }
  return parsed;
}

function isNetworkOfflineError(err) {
  const code = String(err?.code || '').toUpperCase();
  return [
    'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH',
    'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'REQUEST_TIMEOUT'
  ].includes(code);
}

async function safeHttpGetBuffer(rawUrl, {
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxBytes = MAX_IMAGE_BYTES,
  accept = '*/*',
  headers = null,
  allowLocalhost = false,
  redirectsLeft = MAX_REDIRECTS,
  signal = null
} = {}) {
  if (signal && signal.aborted) {
    const err = new Error('ABORTED');
    err.code = 'ABORTED';
    throw err;
  }

  const parsed = await assertSafeOutboundUrl(rawUrl, { allowLocalhost });
  const mod = parsed.protocol === 'https:' ? https : http;

  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      if (signal && onAbort) {
        try { signal.removeEventListener('abort', onAbort); } catch (_e) {}
      }
      if (err) reject(err);
      else resolve(val);
    };

    const req = mod.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
        path: `${parsed.pathname || '/'}${parsed.search || ''}`,
        method: 'GET',
        timeout: timeoutMs,
        headers: {
          'User-Agent': USER_AGENT,
          Accept: accept,
          'Accept-Encoding': 'identity',
          ...(headers && typeof headers === 'object' ? headers : {})
        }
      },
      (res) => {
        const status = Number(res.statusCode || 0);
        if ([301, 302, 303, 307, 308].includes(status) && res.headers.location) {
          res.resume();
          if (redirectsLeft <= 0) {
            const err = new Error('TOO_MANY_REDIRECTS');
            err.code = 'TOO_MANY_REDIRECTS';
            return finish(err);
          }
          let nextUrl;
          try {
            nextUrl = new URL(res.headers.location, parsed).toString();
          } catch (_e) {
            const err = new Error('INVALID_REDIRECT');
            err.code = 'INVALID_REDIRECT';
            return finish(err);
          }
          safeHttpGetBuffer(nextUrl, {
            timeoutMs,
            maxBytes,
            accept,
            headers,
            allowLocalhost,
            redirectsLeft: redirectsLeft - 1,
            signal
          }).then((val) => finish(null, val), (e) => finish(e));
          return;
        }

        if (status < 200 || status >= 300) {
          res.resume();
          const err = new Error(`HTTP_${status}`);
          err.code = `HTTP_${status}`;
          err.statusCode = status;
          return finish(err);
        }

        const contentLen = Number.parseInt(res.headers['content-length'] || '0', 10);
        if (Number.isFinite(contentLen) && contentLen > maxBytes) {
          res.destroy();
          const err = new Error('RESPONSE_TOO_LARGE');
          err.code = 'RESPONSE_TOO_LARGE';
          return finish(err);
        }

        const chunks = [];
        let total = 0;
        res.on('data', (chunk) => {
          total += chunk.length;
          if (total > maxBytes) {
            res.destroy();
            const err = new Error('RESPONSE_TOO_LARGE');
            err.code = 'RESPONSE_TOO_LARGE';
            finish(err);
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          finish(null, {
            status,
            contentType: String(res.headers['content-type'] || ''),
            buffer: Buffer.concat(chunks, total)
          });
        });
        res.on('error', (err) => finish(err));
      }
    );

    const onAbort = () => {
      try { req.destroy(); } catch (_e) {}
      const err = new Error('ABORTED');
      err.code = 'ABORTED';
      finish(err);
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    req.on('timeout', () => {
      try { req.destroy(); } catch (_e) {}
      const err = new Error('REQUEST_TIMEOUT');
      err.code = 'REQUEST_TIMEOUT';
      finish(err);
    });
    req.on('error', (err) => finish(err));
    req.end();
  });
}

async function safeHttpGetJson(url, opts = {}) {
  const res = await safeHttpGetBuffer(url, {
    ...opts,
    maxBytes: MAX_JSON_BYTES,
    accept: 'application/json'
  });
  return JSON.parse(res.buffer.toString('utf8'));
}

function normalizeMatchStr(str) {
  return String(str || '')
    .replace(/\(\s*(?:19|20)\d{2}\s*\)/g, ' ')
    .replace(/\[\s*(?:19|20)\d{2}\s*\]/g, ' ')
    .toLowerCase()
    .replace(/[أإآ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/[\u064B-\u065F]/g, '')
    .replace(/[^\u0600-\u06FFa-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Flexible title matching that never penalizes official titles shorter than the filename
 * (e.g. official "Agent Shaan" vs filename "Agent Shaan Elite Pursuit").
 */
function scoreTitleMatch(query, candidateTitle, referenceFullTitle = '') {
  const scoreOne = (qRaw, cRaw) => {
    const q = normalizeMatchStr(qRaw);
    const c = normalizeMatchStr(cRaw);
    if (!q || !c) return 0;
    if (q === c) return 100;
    // Strong prefix match in either direction (e.g. "agent shaan elite pursuit" starts with "agent shaan")
    if (
      (q.startsWith(`${c} `) && c.length >= 4) ||
      (c.startsWith(`${q} `) && q.length >= 4)
    ) {
      return 90;
    }
    if ((c.includes(q) && q.length >= 4) || (q.includes(c) && c.length >= 4)) {
      return 82;
    }
    const qTokens = q.split(' ').filter((t) => t.length >= 2);
    const cTokens = c.split(' ').filter((t) => t.length >= 2);
    if (qTokens.length === 0 || cTokens.length === 0) return 0;
    const cSet = new Set(cTokens);
    let hits = 0;
    for (const t of qTokens) {
      if (cSet.has(t)) hits += 1;
    }
    if (hits === 0) return 0;
    // Blend overlap coefficient (favors shorter official titles matching every token) with query coverage
    const minLen = Math.min(qTokens.length, cTokens.length);
    const overlapRatio = hits / minLen;
    const coverageRatio = hits / qTokens.length;
    const blended = overlapRatio * 0.72 + coverageRatio * 0.28;
    // Require at least 2 matching tokens when minLen >= 2 for very high score
    const cap = minLen >= 2 && hits >= 2 ? 85 : 68;
    return Math.round(blended * cap);
  };

  const s1 = scoreOne(query, candidateTitle);
  if (!referenceFullTitle || referenceFullTitle === query) return s1;
  return Math.max(s1, scoreOne(referenceFullTitle, candidateTitle));
}

function inferCandidateOrientation(cand) {
  if (cand?.orientation && cand.orientation !== 'unknown') return cand.orientation;
  const w = Number(cand?.width || 0);
  const h = Number(cand?.height || 0);
  if (w > 0 && h > 0) {
    if (h > w * 1.08) return 'portrait';
    if (w > h * 1.08) return 'landscape';
    return 'square';
  }
  return 'unknown';
}

function getOrientationBonus(orientation) {
  if (orientation === 'portrait') return 18;
  if (orientation === 'square') return 8;
  if (orientation === 'landscape') return 2;
  return 6;
}

function rankPosterCandidates(candidates) {
  return [...candidates].sort((a, b) => {
    const scoreA = Number(a.score || 0) + getOrientationBonus(inferCandidateOrientation(a));
    const scoreB = Number(b.score || 0) + getOrientationBonus(inferCandidateOrientation(b));
    return scoreB - scoreA;
  });
}

async function searchTmdbCandidates(query, isSeries, tmdbApiKey, opts, year = null, fullTitle = '') {
  if (!tmdbApiKey) return [];
  const kind = isSeries ? 'tv' : 'movie';
  const lang = /[\u0600-\u06FF]/.test(query) ? 'ar-SA' : 'en-US';
  const yearParam = year
    ? (isSeries ? `&first_air_date_year=${encodeURIComponent(year)}` : `&year=${encodeURIComponent(year)}`)
    : '';
  const url = `https://api.themoviedb.org/3/search/${kind}?api_key=${encodeURIComponent(tmdbApiKey)}&query=${encodeURIComponent(query)}&language=${lang}&include_adult=false${yearParam}`;
  const data = await safeHttpGetJson(url, opts);
  const results = Array.isArray(data?.results) ? data.results : [];
  const out = [];
  for (const r of results) {
    const title = String(r.title || r.name || r.original_title || r.original_name || '').trim();
    const score = Math.max(
      scoreTitleMatch(query, title, fullTitle),
      scoreTitleMatch(query, r.original_title || r.original_name || '', fullTitle)
    );
    if (score < 22) continue;
    if (r.poster_path) {
      out.push({
        url: `https://image.tmdb.org/t/p/w500${r.poster_path}`,
        fallbackUrl: r.backdrop_path ? `https://image.tmdb.org/t/p/w780${r.backdrop_path}` : '',
        source: 'tmdb',
        title,
        score: Math.max(score, 40),
        orientation: 'portrait'
      });
    } else if (r.backdrop_path) {
      // Accept landscape backdrop cleanly when TMDB lacks a portrait poster
      out.push({
        url: `https://image.tmdb.org/t/p/w780${r.backdrop_path}`,
        source: 'tmdb-backdrop',
        title,
        score: Math.max(score, 36),
        orientation: 'landscape'
      });
    }
  }
  return rankPosterCandidates(out).slice(0, 4);
}

async function searchOmdbCandidates(query, isSeries, omdbApiKey, opts, year = null, fullTitle = '') {
  if (!omdbApiKey) return [];
  const typeParam = isSeries ? '&type=series' : '&type=movie';
  const yearParam = year ? `&y=${encodeURIComponent(year)}` : '';
  const url = `https://www.omdbapi.com/?apikey=${encodeURIComponent(omdbApiKey)}&s=${encodeURIComponent(query)}${typeParam}${yearParam}`;
  const data = await safeHttpGetJson(url, opts);
  const results = Array.isArray(data?.Search) ? data.Search : [];
  const out = [];
  for (const r of results) {
    const poster = String(r.Poster || '').trim();
    if (!poster || poster.toUpperCase() === 'N/A' || !/^https?:\/\//i.test(poster)) continue;
    const title = String(r.Title || '').trim();
    const score = scoreTitleMatch(query, title, fullTitle);
    if (score < 22) continue;
    out.push({
      url: poster.replace(/^http:\/\//i, 'https://'),
      source: 'omdb',
      title,
      score: Math.max(score, 38),
      orientation: 'portrait'
    });
  }
  return rankPosterCandidates(out).slice(0, 4);
}

/**
 * Zero-API-key IMDb public suggestion endpoint — finds official IMDb/Amazon/Prime Video posters
 * (both portrait posters and landscape streaming covers like 624x351).
 */
async function searchImdbSuggestionCandidates(query, isSeries, opts, fullTitle = '') {
  const norm = normalizeSpaces(query).toLowerCase();
  if (norm.length < 2) return [];
  const firstChar = /^[a-z0-9]/.test(norm) ? norm[0] : 'x';
  const slug = encodeURIComponent(norm.slice(0, 60));
  const url = `https://v3.sg.media-imdb.com/suggestion/${firstChar}/${slug}.json`;
  const data = await safeHttpGetJson(url, opts);
  const results = Array.isArray(data?.d) ? data.d : [];
  const out = [];
  for (const r of results) {
    const imgUrl = String(r?.i?.imageUrl || '').trim();
    if (!imgUrl || !/^https:\/\//i.test(imgUrl)) continue;
    const title = String(r?.l || '').trim();
    const kind = String(r?.qid || r?.q || '').toLowerCase();
    // Skip pure person/actor entries when looking for movie/series
    if (kind === 'name' || (!kind && String(r?.id || '').startsWith('nm'))) continue;
    const score = scoreTitleMatch(query, title, fullTitle);
    if (score < 22) continue;
    const w = Number(r?.i?.width || 0);
    const h = Number(r?.i?.height || 0);
    const orientation = w > 0 && h > 0 ? (h > w * 1.08 ? 'portrait' : (w > h * 1.08 ? 'landscape' : 'square')) : 'unknown';
    const mediaBonus = isSeries && /tv|series|mini/i.test(kind) ? 5 : (!isSeries && /movie|feature|film/i.test(kind) ? 5 : 0);
    out.push({
      url: imgUrl,
      source: 'imdb',
      title,
      width: w,
      height: h,
      orientation,
      score: Math.min(100, score + mediaBonus)
    });
  }
  return rankPosterCandidates(out).slice(0, 4);
}

async function searchItunesCandidates(query, isSeries, opts, fullTitle = '') {
  const media = isSeries ? 'tvShow' : 'movie';
  const entity = isSeries ? 'tvSeason' : 'movie';
  const url = `https://itunes.apple.com/search?term=${encodeURIComponent(query)}&media=${media}&entity=${entity}&limit=6`;
  const data = await safeHttpGetJson(url, opts);
  const results = Array.isArray(data?.results) ? data.results : [];
  const out = [];
  for (const r of results) {
    const art = String(r.artworkUrl100 || r.artworkUrl60 || '').trim();
    if (!art) continue;
    const title = String(r.trackName || r.collectionName || '').trim();
    const score = scoreTitleMatch(query, title, fullTitle);
    if (score < 22) continue;
    const hiRes = art.replace(/\/\d+x\d+bb\.(jpg|png|webp)$/i, '/600x900bb.jpg');
    out.push({
      url: hiRes,
      fallbackUrl: art,
      source: 'itunes',
      title,
      score,
      orientation: 'portrait'
    });
  }
  return rankPosterCandidates(out).slice(0, 3);
}

async function searchTvMazeCandidates(query, opts, fullTitle = '') {
  const url = `https://api.tvmaze.com/search/shows?q=${encodeURIComponent(query)}`;
  const data = await safeHttpGetJson(url, opts);
  const results = Array.isArray(data) ? data : [];
  const out = [];
  for (const entry of results) {
    const show = entry?.show;
    const img = String(show?.image?.original || show?.image?.medium || '').trim();
    if (!img) continue;
    const score = scoreTitleMatch(query, show?.name || '', fullTitle);
    if (score < 22) continue;
    out.push({
      url: img,
      source: 'tvmaze',
      title: show?.name || '',
      score,
      orientation: 'portrait'
    });
  }
  return rankPosterCandidates(out).slice(0, 3);
}

async function searchWikipediaCandidates(query, isSeries, opts, fullTitle = '') {
  const hasArabic = /[\u0600-\u06FF]/.test(query);
  const lang = hasArabic ? 'ar' : 'en';
  const hint = hasArabic ? (isSeries ? 'مسلسل' : 'فيلم') : (isSeries ? 'TV series' : 'film');
  const searchTerms = [`${query} ${hint}`, query];
  const out = [];
  const seenUrls = new Set();

  for (const term of searchTerms) {
    const url =
      `https://${lang}.wikipedia.org/w/api.php?action=query&generator=search` +
      `&gsrsearch=${encodeURIComponent(term)}&gsrlimit=5&prop=pageimages&piprop=thumbnail&pithumbsize=600&format=json`;
    const data = await safeHttpGetJson(url, opts);
    const pages = data?.query?.pages ? Object.values(data.query.pages) : [];
    for (const pg of pages) {
      const thumb = String(pg?.thumbnail?.source || '').trim();
      if (!thumb || seenUrls.has(thumb)) continue;
      if (/\.svg(?:\.png)?$/i.test(thumb) && /icon|logo|flag|stub|disambig/i.test(thumb)) continue;
      const score = scoreTitleMatch(query, pg?.title || '', fullTitle);
      if (score < 20) continue;
      const w = Number(pg?.thumbnail?.width || 0);
      const h = Number(pg?.thumbnail?.height || 0);
      const orientation = w > 0 && h > 0 ? (h > w * 1.08 ? 'portrait' : (w > h * 1.08 ? 'landscape' : 'square')) : 'unknown';
      seenUrls.add(thumb);
      out.push({
        url: thumb,
        source: `wikipedia-${lang}`,
        title: pg?.title || '',
        width: w,
        height: h,
        orientation,
        score
      });
    }
    if (out.length > 0) break;
  }

  return rankPosterCandidates(out).slice(0, 3);
}

/**
 * Web Image Search Fallback (DuckDuckGo Images + Wikimedia Commons):
 * Triggered only when all Movie/TV API stages find no downloadable poster.
 * Prefers portrait posters when available, while cleanly accepting landscape streaming covers (e.g. Prime Video 624x351).
 */
async function searchDuckDuckGoWebImages(query, isSeries, opts, fullTitle = '') {
  const hasArabic = /[\u0600-\u06FF]/.test(query);
  const suffix = hasArabic ? (isSeries ? 'بوستر مسلسل' : 'بوستر فيلم') : (isSeries ? 'tv series poster' : 'movie poster');
  const searchTerm = `${query} ${suffix}`;
  const htmlRes = await safeHttpGetBuffer(
    `https://duckduckgo.com/?q=${encodeURIComponent(searchTerm)}&iax=images&ia=images`,
    {
      ...opts,
      maxBytes: MAX_HTML_BYTES,
      accept: 'text/html,application/xhtml+xml'
    }
  );
  const html = htmlRes.buffer.toString('utf8');
  const vqdMatch =
    html.match(/vqd=["']([^"']+)["']/i) ||
    html.match(/vqd=([0-9a-zA-Z_-]+)/i);
  if (!vqdMatch || !vqdMatch[1]) return [];

  const apiUrl =
    `https://duckduckgo.com/i.js?l=wt-wt&o=json&q=${encodeURIComponent(searchTerm)}` +
    `&vqd=${encodeURIComponent(vqdMatch[1])}&f=,,,&p=1`;
  const data = await safeHttpGetJson(apiUrl, {
    ...opts,
    headers: { Referer: 'https://duckduckgo.com/' }
  });
  const results = Array.isArray(data?.results) ? data.results : [];
  const out = [];
  for (const r of results) {
    const imgUrl = String(r?.image || '').trim();
    const thumbUrl = String(r?.thumbnail || '').trim();
    if (!imgUrl || !/^https:\/\//i.test(imgUrl)) continue;
    if (/\.svg(?:\?|$)/i.test(imgUrl)) continue;
    const w = Number(r?.width || 0);
    const h = Number(r?.height || 0);
    // Skip tiny favicon/badge images only when dimensions are explicitly reported small
    if (w > 0 && h > 0 && Math.max(w, h) < 160) continue;
    const title = String(r?.title || '').trim();
    const titleScore = scoreTitleMatch(query, title, fullTitle);
    const orientation = w > 0 && h > 0 ? (h > w * 1.08 ? 'portrait' : (w > h * 1.08 ? 'landscape' : 'square')) : 'unknown';
    out.push({
      url: imgUrl,
      fallbackUrl: /^https:\/\//i.test(thumbUrl) ? thumbUrl : '',
      source: 'web-image-ddg',
      title: title || query,
      width: w,
      height: h,
      orientation,
      score: Math.max(titleScore, 35)
    });
  }
  return rankPosterCandidates(out).slice(0, 6);
}

async function searchWikimediaCommonsImages(query, isSeries, opts, fullTitle = '') {
  const hint = /[\u0600-\u06FF]/.test(query) ? '' : (isSeries ? ' series poster' : ' film poster');
  const url =
    `https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrnamespace=6` +
    `&gsrsearch=${encodeURIComponent(`${query}${hint}`)}&gsrlimit=6&prop=imageinfo&iiprop=url|size|mime&format=json`;
  const data = await safeHttpGetJson(url, opts);
  const pages = data?.query?.pages ? Object.values(data.query.pages) : [];
  const out = [];
  for (const pg of pages) {
    const info = Array.isArray(pg?.imageinfo) ? pg.imageinfo[0] : null;
    const imgUrl = String(info?.url || '').trim();
    const mime = String(info?.mime || '').toLowerCase();
    if (!imgUrl || !['image/jpeg', 'image/png', 'image/webp'].includes(mime)) continue;
    const w = Number(info?.width || 0);
    const h = Number(info?.height || 0);
    if (w > 0 && h > 0 && Math.max(w, h) < 160) continue;
    const title = String(pg?.title || '').replace(/^File:/i, '').replace(/\.[^.]+$/, '');
    const score = scoreTitleMatch(query, title, fullTitle);
    if (score < 22) continue;
    const orientation = w > 0 && h > 0 ? (h > w * 1.08 ? 'portrait' : (w > h * 1.08 ? 'landscape' : 'square')) : 'unknown';
    out.push({
      url: imgUrl,
      source: 'web-image-commons',
      title,
      width: w,
      height: h,
      orientation,
      score
    });
  }
  return rankPosterCandidates(out).slice(0, 4);
}

async function searchWebImageFallbackCandidates(stageQueries, isSeries, opts, fullTitle = '') {
  const collected = [];
  const triedQ = new Set();
  for (const q of stageQueries) {
    const cleanQ = normalizeSpaces(q);
    if (cleanQ.length < 2 || triedQ.has(cleanQ.toLowerCase())) continue;
    triedQ.add(cleanQ.toLowerCase());
    if (opts.signal && opts.signal.aborted) break;

    try {
      const ddgHits = await searchDuckDuckGoWebImages(cleanQ, isSeries, opts, fullTitle);
      if (ddgHits.length > 0) {
        collected.push(...ddgHits);
        break;
      }
    } catch (err) {
      if (err?.code === 'ABORTED') throw err;
    }

    try {
      const commonsHits = await searchWikimediaCommonsImages(cleanQ, isSeries, opts, fullTitle);
      if (commonsHits.length > 0) {
        collected.push(...commonsHits);
        break;
      }
    } catch (err) {
      if (err?.code === 'ABORTED') throw err;
    }
  }
  return rankPosterCandidates(collected);
}

function normalizeCustomProviderEntries(rawRes, defaultSource = 'custom') {
  if (!rawRes) return [];
  const list = Array.isArray(rawRes) ? rawRes : [rawRes];
  const out = [];
  for (const entry of list) {
    if (typeof entry === 'string') {
      out.push({ url: entry, source: defaultSource, score: 90, orientation: 'unknown' });
    } else if (entry && entry.url) {
      out.push({
        url: entry.url,
        fallbackUrl: entry.fallbackUrl || '',
        source: entry.source || defaultSource,
        title: entry.title || '',
        width: Number(entry.width || 0),
        height: Number(entry.height || 0),
        orientation: entry.orientation || 'unknown',
        score: Number(entry.score || 90)
      });
    }
  }
  return out;
}

/**
 * Download & verify candidate images.
 * - Accepts both portrait and landscape/streaming ratios (e.g. Prime Video 624x351) as long as Magic Bytes pass.
 * - When the first verified image is landscape and another higher-preference portrait candidate exists,
 *   opportunistically tries 1 portrait candidate so portrait posters are preferred when available.
 */
async function downloadBestVerifiedCandidate(candidates, { timeoutMs, allowLocalhost, signal, cleaned }) {
  const ranked = rankPosterCandidates(candidates);
  const triedUrls = new Set();
  let bestLandscape = null;
  let networkFailures = 0;

  for (const cand of ranked) {
    const urlsToTry = [cand.url, cand.fallbackUrl].filter(Boolean);
    for (const targetUrl of urlsToTry) {
      if (triedUrls.has(targetUrl)) continue;
      triedUrls.add(targetUrl);
      if (signal && signal.aborted) {
        return { ok: false, reason: 'ABORTED', networkFailures };
      }
      // If we already verified a valid landscape cover, only inspect candidates that might be portrait
      if (bestLandscape && inferCandidateOrientation(cand) === 'landscape') {
        continue;
      }
      try {
        const dl = await safeHttpGetBuffer(targetUrl, {
          timeoutMs,
          maxBytes: MAX_IMAGE_BYTES,
          accept: 'image/webp,image/jpeg,image/png,image/*;q=0.8',
          allowLocalhost,
          signal
        });
        const imgCheck = detectValidPosterImage(dl.buffer);
        if (!imgCheck.ok) continue;

        const verified = {
          ok: true,
          buffer: dl.buffer,
          ext: imgCheck.ext,
          mime: imgCheck.mime,
          width: imgCheck.width,
          height: imgCheck.height,
          orientation: imgCheck.orientation,
          source: cand.source || 'web',
          matchedTitle: cand.title || cleaned.coreTitle,
          matchedStage: cand.matchedStage || null,
          matchedQuery: cand.matchedQuery || cleaned.coreTitle,
          cleaned
        };

        if (imgCheck.orientation === 'portrait' || imgCheck.orientation === 'square' || imgCheck.orientation === 'unknown') {
          return { ...verified, networkFailures };
        }
        // Valid landscape image (e.g. Prime Video 624x351): keep it as guaranteed winner while checking if a portrait candidate is also available
        if (!bestLandscape) {
          bestLandscape = verified;
        }
      } catch (err) {
        if (err?.code === 'ABORTED') return { ok: false, reason: 'ABORTED', networkFailures };
        if (isNetworkOfflineError(err)) networkFailures += 1;
      }
    }
  }

  if (bestLandscape) {
    return { ...bestLandscape, networkFailures };
  }
  return { ok: false, reason: 'DOWNLOAD_VALIDATION_FAILED', networkFailures };
}

/**
 * Resolve & download a verified poster image (JPG/PNG/WEBP) for a single media item
 * using 3-stage progressive fallback search + Stage 4 web image search fallback.
 */
async function fetchPosterImageOnline(itemInfo, opts = {}) {
  const timeoutMs = Number(opts.timeoutMs || DEFAULT_TIMEOUT_MS);
  const allowLocalhost = Boolean(opts.allowLocalhost);
  const signal = opts.signal || null;
  const tmdbApiKey = String(opts.tmdbApiKey || process.env.TMDB_API_KEY || '').trim();
  const omdbApiKey = String(opts.omdbApiKey || process.env.OMDB_API_KEY || '').trim();
  const allowWebFallback = opts.allowWebFallback !== false;
  const isSeries = Boolean(itemInfo?.isSeries);

  const cleaned = cleanMediaTitleForPosterSearch(itemInfo?.title || '');
  const stages = Array.isArray(cleaned.stages) && cleaned.stages.length
    ? cleaned.stages
    : buildProgressiveSearchStages(cleaned);
  if (!stages.length) {
    return { ok: false, reason: 'EMPTY_CLEAN_TITLE', cleaned };
  }

  const candidateUrls = [];
  let networkFailures = 0;
  let totalAttempts = 0;

  // 1) Movie/TV Metadata APIs across progressive stages (Stage 1: Full+Year -> Stage 2: Full No-Year -> Stage 3: Shortened 2-3 words)
  if (typeof opts.customProvider === 'function') {
    for (const st of stages) {
      if (signal && signal.aborted) return { ok: false, reason: 'ABORTED', cleaned };
      totalAttempts += 1;
      try {
        const customRes = await opts.customProvider({
          itemInfo,
          cleaned,
          isSeries,
          stage: st.stage,
          stageKind: st.kind,
          query: st.query,
          year: st.year,
          queryWithYear: st.queryWithYear
        });
        const entries = normalizeCustomProviderEntries(customRes, 'custom').map((c) => ({
          ...c,
          matchedStage: st.stage,
          matchedQuery: st.query
        }));
        if (entries.length > 0) {
          candidateUrls.push(...entries);
          break;
        }
      } catch (err) {
        if (err?.code === 'ABORTED') return { ok: false, reason: 'ABORTED', cleaned };
        if (isNetworkOfflineError(err)) networkFailures += 1;
      }
    }
  } else {
    const httpOpts = { timeoutMs, allowLocalhost, signal };
    const triedProviderQueries = new Set();
    const enqueueProvider = (list, key, fn) => {
      if (triedProviderQueries.has(key)) return;
      triedProviderQueries.add(key);
      list.push(fn);
    };

    for (const st of stages) {
      if (signal && signal.aborted) return { ok: false, reason: 'ABORTED', cleaned };
      const q = st.query;
      const qLow = q.toLowerCase();
      const yKey = st.year || '';
      const hasArabic = /[\u0600-\u06FF]/.test(q);
      const providers = [];

      if (tmdbApiKey) {
        enqueueProvider(providers, `tmdb:${qLow}:${yKey}`, () => searchTmdbCandidates(q, isSeries, tmdbApiKey, httpOpts, st.year, cleaned.coreTitle));
      }
      if (omdbApiKey) {
        enqueueProvider(providers, `omdb:${qLow}:${yKey}`, () => searchOmdbCandidates(q, isSeries, omdbApiKey, httpOpts, st.year, cleaned.coreTitle));
      }
      if (hasArabic) {
        enqueueProvider(providers, `wiki:${qLow}`, () => searchWikipediaCandidates(q, isSeries, httpOpts, cleaned.coreTitle));
        enqueueProvider(providers, `itunes:${(st.year ? st.queryWithYear : q).toLowerCase()}`, () => searchItunesCandidates(st.year ? st.queryWithYear : q, isSeries, httpOpts, cleaned.coreTitle));
      } else {
        enqueueProvider(providers, `imdb:${qLow}`, () => searchImdbSuggestionCandidates(q, isSeries, httpOpts, cleaned.coreTitle));
        enqueueProvider(providers, `itunes:${(st.year ? st.queryWithYear : q).toLowerCase()}`, () => searchItunesCandidates(st.year ? st.queryWithYear : q, isSeries, httpOpts, cleaned.coreTitle));
        if (isSeries) {
          enqueueProvider(providers, `tvmaze:${qLow}`, () => searchTvMazeCandidates(q, httpOpts, cleaned.coreTitle));
        }
        enqueueProvider(providers, `wiki:${qLow}`, () => searchWikipediaCandidates(q, isSeries, httpOpts, cleaned.coreTitle));
      }

      const stageHits = [];
      for (const runProvider of providers) {
        if (signal && signal.aborted) return { ok: false, reason: 'ABORTED', cleaned };
        totalAttempts += 1;
        try {
          const hits = await runProvider();
          if (hits && hits.length > 0) {
            const tagged = hits.map((h) => ({ ...h, matchedStage: st.stage, matchedQuery: q }));
            stageHits.push(...tagged);
            candidateUrls.push(...tagged);
            if (tagged[0].score >= 75 && inferCandidateOrientation(tagged[0]) === 'portrait') {
              break;
            }
          }
        } catch (err) {
          if (err?.code === 'ABORTED') return { ok: false, reason: 'ABORTED', cleaned };
          if (isNetworkOfflineError(err)) {
            networkFailures += 1;
            if (networkFailures >= 3 && candidateUrls.length === 0) {
              return { ok: false, reason: 'OFFLINE', offline: true, cleaned };
            }
          }
        }
      }

      // Stop progressing to shorter stages once we found a strong match in the current stage
      if (stageHits.length > 0 && rankPosterCandidates(stageHits)[0].score >= 60) {
        break;
      }
    }
  }

  // Try downloading & verifying Movie/TV API candidates first
  if (candidateUrls.length > 0) {
    const dlRes = await downloadBestVerifiedCandidate(candidateUrls, {
      timeoutMs,
      allowLocalhost,
      signal,
      cleaned
    });
    networkFailures += dlRes.networkFailures || 0;
    if (dlRes.ok) return dlRes;
    if (dlRes.reason === 'ABORTED') return { ok: false, reason: 'ABORTED', cleaned };
  }

  // 2) Stage 4 — Web Image Search Fallback (when Movie/TV APIs returned no usable poster)
  if (allowWebFallback && !(totalAttempts > 0 && networkFailures >= totalAttempts && candidateUrls.length === 0)) {
    const fallbackQueries = [];
    if (cleaned.coreTitle) fallbackQueries.push(cleaned.year ? `${cleaned.coreTitle} ${cleaned.year}` : cleaned.coreTitle);
    if (cleaned.coreTitle && cleaned.year) fallbackQueries.push(cleaned.coreTitle);
    for (const sq of cleaned.shortQueries || []) {
      fallbackQueries.push(sq);
    }

    let webCandidates = [];
    if (typeof opts.webFallbackProvider === 'function') {
      totalAttempts += 1;
      try {
        const resWeb = await opts.webFallbackProvider({
          itemInfo,
          cleaned,
          isSeries,
          queries: fallbackQueries
        });
        webCandidates = normalizeCustomProviderEntries(resWeb, 'web-fallback').map((c) => ({
          ...c,
          matchedStage: 4,
          matchedQuery: fallbackQueries[0] || cleaned.coreTitle
        }));
      } catch (err) {
        if (err?.code === 'ABORTED') return { ok: false, reason: 'ABORTED', cleaned };
        if (isNetworkOfflineError(err)) networkFailures += 1;
      }
    } else if (typeof opts.customProvider !== 'function') {
      totalAttempts += 1;
      try {
        webCandidates = (await searchWebImageFallbackCandidates(
          fallbackQueries.slice(0, 3),
          isSeries,
          { timeoutMs, allowLocalhost, signal },
          cleaned.coreTitle
        )).map((c) => ({
          ...c,
          matchedStage: 4,
          matchedQuery: fallbackQueries[0] || cleaned.coreTitle
        }));
      } catch (err) {
        if (err?.code === 'ABORTED') return { ok: false, reason: 'ABORTED', cleaned };
        if (isNetworkOfflineError(err)) networkFailures += 1;
      }
    }

    if (webCandidates.length > 0) {
      const webDl = await downloadBestVerifiedCandidate(webCandidates, {
        timeoutMs,
        allowLocalhost,
        signal,
        cleaned
      });
      networkFailures += webDl.networkFailures || 0;
      if (webDl.ok) return webDl;
      if (webDl.reason === 'ABORTED') return { ok: false, reason: 'ABORTED', cleaned };
    }
  }

  if (candidateUrls.length === 0) {
    const offline = totalAttempts > 0 && networkFailures >= totalAttempts;
    return { ok: false, reason: offline ? 'OFFLINE' : 'NO_MATCH', offline, cleaned };
  }
  return { ok: false, reason: 'DOWNLOAD_VALIDATION_FAILED', cleaned };
}

function writeBufferAtomically(targetPath, buffer) {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${targetPath}.tmp_${process.pid}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  fs.writeFileSync(tmpPath, buffer);
  try {
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try { fs.unlinkSync(tmpPath); } catch (_e) {}
    throw err;
  }
}

function isValidImageFileOnDisk(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return false;
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size < 64 || st.size > MAX_IMAGE_BYTES) return false;
    const fd = fs.openSync(filePath, 'r');
    try {
      const head = Buffer.alloc(16);
      const read = fs.readSync(fd, head, 0, 16, 0);
      if (read < 12) return false;
      if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return true;
      if (
        head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47 &&
        head[4] === 0x0d && head[5] === 0x0a && head[6] === 0x1a && head[7] === 0x0a
      ) return true;
      if (head.slice(0, 4).toString('ascii') === 'RIFF' && head.slice(8, 12).toString('ascii') === 'WEBP') return true;
      return false;
    } finally {
      fs.closeSync(fd);
    }
  } catch (_e) {
    return false;
  }
}

function findLocalDiskPosterNearItem(item) {
  const fullPath = String(item?.full_path || '').trim();
  if (!fullPath) return '';
  try {
    if (!fs.existsSync(fullPath)) return '';
    const st = fs.statSync(fullPath);
    const exts = ['.jpg', '.jpeg', '.png', '.webp'];
    if (st.isDirectory()) {
      for (const base of ['poster', 'cover', 'folder', 'thumb', 'backdrop']) {
        for (const ext of exts) {
          const cand = path.join(fullPath, `${base}${ext}`);
          if (isValidImageFileOnDisk(cand)) return cand;
        }
      }
      return '';
    }
    if (st.isFile()) {
      const dir = path.dirname(fullPath);
      const base = path.parse(fullPath).name;
      for (const ext of exts) {
        const sibling = path.join(dir, `${base}${ext}`);
        if (isValidImageFileOnDisk(sibling)) return sibling;
      }
      return '';
    }
  } catch (_e) {}
  return '';
}

/**
 * Compute safe local disk destination inside movie/series folder:
 * - For folders (series or movie folders): <folder>/poster.<ext>
 * - For single video/movie files: <dir>/<filename-without-ext>.<ext>
 */
function resolveFolderPosterTargetPath(item, ext) {
  const fullPath = String(item?.full_path || '').trim();
  if (!fullPath) return '';
  const safeExt = ['.jpg', '.png', '.webp'].includes(ext) ? ext : '.jpg';
  try {
    if (!fs.existsSync(fullPath)) return '';
    const st = fs.statSync(fullPath);
    if (st.isDirectory()) {
      return path.join(fullPath, `poster${safeExt}`);
    }
    if (st.isFile()) {
      const dir = path.dirname(fullPath);
      const base = path.parse(fullPath).name;
      if (!base) return '';
      return path.join(dir, `${base}${safeExt}`);
    }
  } catch (_e) {}
  return '';
}

module.exports = {
  cleanMediaTitleForPosterSearch,
  buildProgressiveSearchStages,
  scoreTitleMatch,
  parseImageDimensions,
  rankPosterCandidates,
  detectValidPosterImage,
  fetchPosterImageOnline,
  isValidImageFileOnDisk,
  findLocalDiskPosterNearItem,
  resolveFolderPosterTargetPath,
  writeBufferAtomically,
  isNetworkOfflineError
};
