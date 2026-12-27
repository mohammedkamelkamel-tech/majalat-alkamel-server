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
const MAX_REDIRECTS = 3;
const USER_AGENT = 'AlkamelStrahaPosterFetcher/2.0 (Local LAN Media Server)';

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

function normalizeSpaces(str) {
  return String(str || '').replace(/\s+/g, ' ').trim();
}

/**
 * Clean movie/series title for accurate online poster search:
 * - Removes file extensions, years (e.g. 2026), brackets, symbols, quality/rip tags, and Arabic qualifiers.
 * - Produces ordered search candidates (clean title, stripped prefix title, Latin/English extract if mixed).
 */
function cleanMediaTitleForPosterSearch(rawTitle) {
  const original = String(rawTitle || '').trim();
  if (!original) {
    return { original: '', cleanTitle: '', coreTitle: '', latinTitle: '', arabicTitle: '', year: null, queries: [] };
  }

  let s = original.replace(VIDEO_EXT_RE, '');

  const yearMatch = s.match(/(?:^|[\s._\-\(\[\{])((?:19|20)\d{2})(?=$|[\s._\-\)\]\}])/);
  const year = yearMatch ? Number.parseInt(yearMatch[1], 10) : null;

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

  const coreTitle = normalizeSpaces(s.replace(MEDIA_PREFIX_RE, ''));
  const cleanTitle = s;

  const latinPart = normalizeSpaces((coreTitle || cleanTitle).replace(/[^a-zA-Z0-9\s']/g, ' '));
  const arabicPart = normalizeSpaces((coreTitle || cleanTitle).replace(/[^\u0600-\u06FF\s]/g, ' '));

  const candidates = [];
  const pushUnique = (q) => {
    const t = normalizeSpaces(q);
    if (t.length < 2) return;
    const key = t.toLowerCase();
    if (!candidates.some((c) => c.toLowerCase() === key)) {
      candidates.push(t);
    }
  };

  if (coreTitle) pushUnique(coreTitle);
  if (cleanTitle && cleanTitle !== coreTitle) pushUnique(cleanTitle);
  if (latinPart && latinPart.length >= 2 && /[a-zA-Z]{2,}/.test(latinPart)) pushUnique(latinPart);
  if (arabicPart && arabicPart.length >= 2) pushUnique(arabicPart);

  return {
    original,
    cleanTitle,
    coreTitle: coreTitle || cleanTitle,
    latinTitle: latinPart,
    arabicTitle: arabicPart,
    year,
    queries: candidates.slice(0, 4)
  };
}

/**
 * Validate downloaded bytes are a genuine JPG, PNG, or WEBP image via Magic Bytes.
 */
function detectValidPosterImage(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 64) {
    return { ok: false, reason: 'TOO_SMALL_OR_EMPTY' };
  }
  if (buffer.length > MAX_IMAGE_BYTES) {
    return { ok: false, reason: 'IMAGE_TOO_LARGE' };
  }
  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { ok: true, ext: '.jpg', mime: 'image/jpeg' };
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47 &&
    buffer[4] === 0x0d && buffer[5] === 0x0a && buffer[6] === 0x1a && buffer[7] === 0x0a
  ) {
    return { ok: true, ext: '.png', mime: 'image/png' };
  }
  // WEBP: RIFF....WEBP
  if (
    buffer.length >= 12 &&
    buffer.slice(0, 4).toString('ascii') === 'RIFF' &&
    buffer.slice(8, 12).toString('ascii') === 'WEBP'
  ) {
    return { ok: true, ext: '.webp', mime: 'image/webp' };
  }
  return { ok: false, reason: 'UNSUPPORTED_OR_CORRUPT_IMAGE' };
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
          'Accept-Encoding': 'identity'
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
    .toLowerCase()
    .replace(/[أإآ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/[\u064B-\u065F]/g, '')
    .replace(/[^\u0600-\u06FFa-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function scoreTitleMatch(query, candidateTitle) {
  const q = normalizeMatchStr(query);
  const c = normalizeMatchStr(candidateTitle);
  if (!q || !c) return 0;
  if (q === c) return 100;
  if (c.includes(q) || q.includes(c)) return 80;
  const qTokens = q.split(' ').filter((t) => t.length >= 2);
  const cTokens = new Set(c.split(' ').filter((t) => t.length >= 2));
  if (qTokens.length === 0 || cTokens.size === 0) return 0;
  let hits = 0;
  for (const t of qTokens) {
    if (cTokens.has(t)) hits += 1;
  }
  return Math.round((hits / qTokens.length) * 70);
}

async function searchItunesCandidates(query, isSeries, opts) {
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
    const score = scoreTitleMatch(query, title);
    if (score < 25) continue;
    const hiRes = art.replace(/\/\d+x\d+bb\.(jpg|png|webp)$/i, '/600x900bb.jpg');
    out.push({ url: hiRes, fallbackUrl: art, source: 'itunes', title, score });
  }
  out.sort((a, b) => b.score - a.score);
  return out.slice(0, 3);
}

async function searchTvMazeCandidates(query, opts) {
  const url = `https://api.tvmaze.com/search/shows?q=${encodeURIComponent(query)}`;
  const data = await safeHttpGetJson(url, opts);
  const results = Array.isArray(data) ? data : [];
  const out = [];
  for (const entry of results) {
    const show = entry?.show;
    const img = String(show?.image?.original || show?.image?.medium || '').trim();
    if (!img) continue;
    const score = scoreTitleMatch(query, show?.name || '');
    if (score < 25) continue;
    out.push({ url: img, source: 'tvmaze', title: show?.name || '', score });
  }
  out.sort((a, b) => b.score - a.score);
  return out.slice(0, 3);
}

async function searchWikipediaCandidates(query, isSeries, opts) {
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
      const score = scoreTitleMatch(query, pg?.title || '');
      if (score < 20) continue;
      seenUrls.add(thumb);
      out.push({ url: thumb, source: `wikipedia-${lang}`, title: pg?.title || '', score });
    }
    if (out.length > 0) break;
  }

  out.sort((a, b) => b.score - a.score);
  return out.slice(0, 3);
}

async function searchTmdbCandidates(query, isSeries, tmdbApiKey, opts) {
  if (!tmdbApiKey) return [];
  const kind = isSeries ? 'tv' : 'movie';
  const lang = /[\u0600-\u06FF]/.test(query) ? 'ar-SA' : 'en-US';
  const url = `https://api.themoviedb.org/3/search/${kind}?api_key=${encodeURIComponent(tmdbApiKey)}&query=${encodeURIComponent(query)}&language=${lang}&include_adult=false`;
  const data = await safeHttpGetJson(url, opts);
  const results = Array.isArray(data?.results) ? data.results : [];
  const out = [];
  for (const r of results) {
    if (!r.poster_path) continue;
    const title = String(r.title || r.name || r.original_title || r.original_name || '').trim();
    const score = Math.max(scoreTitleMatch(query, title), scoreTitleMatch(query, r.original_title || r.original_name || ''));
    out.push({
      url: `https://image.tmdb.org/t/p/w500${r.poster_path}`,
      source: 'tmdb',
      title,
      score: Math.max(score, 40)
    });
  }
  out.sort((a, b) => b.score - a.score);
  return out.slice(0, 3);
}

/**
 * Resolve & download a verified poster image (JPG/PNG/WEBP) for a single media item.
 */
async function fetchPosterImageOnline(itemInfo, opts = {}) {
  const timeoutMs = Number(opts.timeoutMs || DEFAULT_TIMEOUT_MS);
  const allowLocalhost = Boolean(opts.allowLocalhost);
  const signal = opts.signal || null;
  const tmdbApiKey = String(opts.tmdbApiKey || process.env.TMDB_API_KEY || '').trim();
  const isSeries = Boolean(itemInfo?.isSeries);

  const cleaned = cleanMediaTitleForPosterSearch(itemInfo?.title || '');
  if (!cleaned.queries.length) {
    return { ok: false, reason: 'EMPTY_CLEAN_TITLE', cleaned };
  }

  const candidateUrls = [];
  let networkFailures = 0;
  let totalAttempts = 0;

  // Optional custom provider (e.g. local mock server in tests or custom integration)
  if (typeof opts.customProvider === 'function') {
    totalAttempts += 1;
    try {
      const customRes = await opts.customProvider({ itemInfo, cleaned, isSeries });
      if (customRes) {
        const list = Array.isArray(customRes) ? customRes : [customRes];
        for (const entry of list) {
          if (typeof entry === 'string') {
            candidateUrls.push({ url: entry, source: 'custom', score: 100 });
          } else if (entry && entry.url) {
            candidateUrls.push({ url: entry.url, source: entry.source || 'custom', score: entry.score || 100 });
          }
        }
      }
    } catch (err) {
      if (isNetworkOfflineError(err)) networkFailures += 1;
    }
  } else {
    const httpOpts = { timeoutMs, allowLocalhost, signal };
    for (const q of cleaned.queries.slice(0, 2)) {
      if (signal && signal.aborted) return { ok: false, reason: 'ABORTED', cleaned };
      const hasArabic = /[\u0600-\u06FF]/.test(q);

      const providers = [];
      if (tmdbApiKey) providers.push(() => searchTmdbCandidates(q, isSeries, tmdbApiKey, httpOpts));
      if (hasArabic) {
        providers.push(() => searchWikipediaCandidates(q, isSeries, httpOpts));
        providers.push(() => searchItunesCandidates(q, isSeries, httpOpts));
      } else {
        providers.push(() => searchItunesCandidates(q, isSeries, httpOpts));
        if (isSeries) providers.push(() => searchTvMazeCandidates(q, httpOpts));
        providers.push(() => searchWikipediaCandidates(q, isSeries, httpOpts));
      }

      for (const runProvider of providers) {
        if (signal && signal.aborted) return { ok: false, reason: 'ABORTED', cleaned };
        totalAttempts += 1;
        try {
          const hits = await runProvider();
          if (hits && hits.length > 0) {
            candidateUrls.push(...hits);
            if (hits[0].score >= 70) break;
          }
        } catch (err) {
          if (err?.code === 'ABORTED') return { ok: false, reason: 'ABORTED', cleaned };
          if (isNetworkOfflineError(err)) {
            networkFailures += 1;
            if (networkFailures >= 2 && candidateUrls.length === 0) {
              return { ok: false, reason: 'OFFLINE', offline: true, cleaned };
            }
          }
        }
      }
      if (candidateUrls.length > 0 && candidateUrls[0].score >= 70) break;
    }
  }

  if (candidateUrls.length === 0) {
    const offline = totalAttempts > 0 && networkFailures >= totalAttempts;
    return { ok: false, reason: offline ? 'OFFLINE' : 'NO_MATCH', offline, cleaned };
  }

  // Try downloading candidate URLs until one passes Magic Bytes (JPG/PNG/WEBP)
  const triedUrls = new Set();
  for (const cand of candidateUrls) {
    const urlsToTry = [cand.url, cand.fallbackUrl].filter(Boolean);
    for (const targetUrl of urlsToTry) {
      if (triedUrls.has(targetUrl)) continue;
      triedUrls.add(targetUrl);
      if (signal && signal.aborted) return { ok: false, reason: 'ABORTED', cleaned };
      try {
        const dl = await safeHttpGetBuffer(targetUrl, {
          timeoutMs,
          maxBytes: MAX_IMAGE_BYTES,
          accept: 'image/webp,image/jpeg,image/png,image/*;q=0.8',
          allowLocalhost,
          signal
        });
        const imgCheck = detectValidPosterImage(dl.buffer);
        if (imgCheck.ok) {
          return {
            ok: true,
            buffer: dl.buffer,
            ext: imgCheck.ext,
            mime: imgCheck.mime,
            source: cand.source || 'web',
            matchedTitle: cand.title || cleaned.coreTitle,
            cleaned
          };
        }
      } catch (err) {
        if (err?.code === 'ABORTED') return { ok: false, reason: 'ABORTED', cleaned };
        if (isNetworkOfflineError(err)) networkFailures += 1;
      }
    }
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
  detectValidPosterImage,
  fetchPosterImageOnline,
  isValidImageFileOnDisk,
  findLocalDiskPosterNearItem,
  resolveFolderPosterTargetPath,
  writeBufferAtomically,
  isNetworkOfflineError
};
