'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const SENSITIVE_URL_PATTERNS = [
  /\0/,
  /(?:^|[\\/])\.\.(?:[\\/]|$)/,
  /%2e%2e/i,
  /%252e/i,
  /%5c\.\./i,
  /\.\.%5c/i,
  /(?:^|\/)\.(?:env|git|htaccess|htpasswd|npmrc|ssh)(?:\/|$|\.)/i,
  /(?:^|\/)(?:magazine\.db(?:-wal|-shm|-journal)?|server\.config\.json|package(?:-lock)?\.json|server\.js)$/i,
  /^\/(?:logs|runtime|backups|config|database|scripts)(?:\/|$)/i,
  /^[\\/]{2}/
];

const WINDOWS_RESERVED_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

function decodeSafe(value) {
  try {
    return decodeURIComponent(String(value || ''));
  } catch (_e) {
    return null;
  }
}

function isSuspiciousRequestPath(rawUrl) {
  const urlOnly = String(rawUrl || '').split('?')[0];
  if (!urlOnly) return false;
  if (SENSITIVE_URL_PATTERNS.some((re) => re.test(urlOnly))) return true;

  const decoded = decodeSafe(urlOnly);
  if (decoded === null) return true; // Malformed percent-encoding
  if (SENSITIVE_URL_PATTERNS.some((re) => re.test(decoded))) return true;

  // Double-encoded traversal check
  const decodedTwice = decodeSafe(decoded);
  if (decodedTwice && SENSITIVE_URL_PATTERNS.some((re) => re.test(decodedTwice))) return true;

  // Windows reserved filenames in path segments
  const segments = decoded.split(/[\\/]+/).filter(Boolean);
  if (segments.some((seg) => WINDOWS_RESERVED_NAME_RE.test(seg))) return true;

  return false;
}

/**
 * Verifies real binary magic bytes for uploaded images (PNG, JPEG, GIF, WEBP)
 * to block disguised HTML/SVG/script payloads uploaded with fake image MIME prefixes.
 */
function hasValidImageMagicBytes(buffer, ext = '') {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) return false;
  const normalizedExt = String(ext || '').toLowerCase().replace(/^\./, '');
  const isPng =
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a;
  const isJpeg =
    buffer.length >= 3 &&
    buffer[0] === 0xff &&
    buffer[1] === 0xd8 &&
    buffer[2] === 0xff;
  const isGif =
    buffer.length >= 6 &&
    (buffer.subarray(0, 6).toString('ascii') === 'GIF87a' ||
      buffer.subarray(0, 6).toString('ascii') === 'GIF89a');
  const isWebp =
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP';

  if (normalizedExt === 'png') return isPng;
  if (normalizedExt === 'jpg' || normalizedExt === 'jpeg') return isJpeg;
  if (normalizedExt === 'gif') return isGif;
  if (normalizedExt === 'webp') return isWebp;
  return isPng || isJpeg || isGif || isWebp;
}

/**
 * Resolves a filesystem path safely using realpathSync (when it exists)
 * to ensure symbolic links or junctions cannot escape authorized media roots.
 */
function resolveRealPathSafe(targetPath) {
  try {
    if (!targetPath || !fs.existsSync(targetPath)) return null;
    return fs.realpathSync(targetPath);
  } catch (_e) {
    return null;
  }
}

function createSecurityMiddleware(logger) {
  return (req, res, next) => {
    // Essential security headers (no extra services, safe for local LAN browsing)
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    res.setHeader('X-Permitted-Cross-Domain-Policies', 'none');

    const reqPath = String(req.path || '');

    // Prevent shared LAN proxies/browsers from caching sensitive auth/admin API payloads
    if (reqPath.startsWith('/api/admin') || reqPath.startsWith('/api/auth')) {
      res.setHeader('Cache-Control', 'no-store, private');
      res.setHeader('Pragma', 'no-cache');
    }

    // Enforce UTF-8 Arabic JSON Content-Type for all API routes
    if (reqPath.startsWith('/api')) {
      const originalJson = res.json.bind(res);
      res.json = (body) => {
        if (!res.headersSent) {
          res.setHeader('Content-Type', 'application/json; charset=utf-8');
        }
        return originalJson(body);
      };
    }

    // Block path traversal, null bytes, dotfiles, DB/config snooping, and UNC attempts
    if (isSuspiciousRequestPath(req.originalUrl || req.url)) {
      if (logger) {
        logger.security('تم منع محاولة وصول غير مصرح به لمسار محمي', {
          ip: String(req.socket?.remoteAddress || '').replace(/^::ffff:/, ''),
          method: req.method,
          url: req.originalUrl || req.url
        });
      }
      if (reqPath.startsWith('/api')) {
        return res.status(403).json({
          ok: false,
          error: 'وصول مرفوض: المسار المطلوب محمي وغير مصرح بالوصول إليه.'
        });
      }
      return res
        .status(403)
        .type('text/plain; charset=utf-8')
        .send('وصول مرفوض: المسار المطلوب غير مصرح به.');
    }

    return next();
  };
}

/**
 * Zero-dependency HTTP Brotli (br) + Gzip compression for compressible text/JSON/CSS/JS/VTT payloads >= 1 KB.
 * Skips binary streams, Range requests, and downloads so media streaming stays zero-overhead.
 */
const COMPRESSIBLE_CONTENT_TYPE_RE = /^(?:text\/|application\/json|application\/javascript|application\/x-javascript|application\/xml|image\/svg\+xml)/i;

function pickResponseEncoding(acceptEncodingHeader) {
  const accept = String(acceptEncodingHeader || '');
  if (/\bbr\b/i.test(accept) && typeof zlib.createBrotliCompress === 'function') {
    return 'br';
  }
  if (/\bgzip\b/i.test(accept)) {
    return 'gzip';
  }
  return '';
}

function createCompressionMiddleware(minBytes = 1024) {
  return (req, res, next) => {
    const selectedEncoding = pickResponseEncoding(req.headers['accept-encoding']);
    if (
      req.method === 'HEAD' ||
      req.headers.range ||
      !selectedEncoding ||
      String(req.path || '').startsWith('/stream/') ||
      String(req.path || '').startsWith('/download/') ||
      String(req.path || '').startsWith('/api/stream/') ||
      String(req.path || '').startsWith('/api/download/') ||
      String(req.path || '').startsWith('/api/movie/')
    ) {
      return next();
    }

    const origSend = res.send.bind(res);
    const origWrite = res.write.bind(res);
    const origEnd = res.end.bind(res);
    let streamDecisionMade = false;
    let compressStream = null;

    function initStreamCompressIfEligible(firstChunkLen = 0) {
      if (streamDecisionMade) return Boolean(compressStream);
      streamDecisionMade = true;

      if (
        res.headersSent ||
        res.getHeader('Content-Encoding') ||
        res.statusCode !== 200
      ) {
        return false;
      }

      const ctype = String(res.getHeader('Content-Type') || '');
      if (!ctype || !COMPRESSIBLE_CONTENT_TYPE_RE.test(ctype)) {
        return false;
      }

      const rawLen = res.getHeader('Content-Length');
      const declaredLen = rawLen !== undefined ? Number(rawLen) : NaN;
      if (Number.isFinite(declaredLen) && declaredLen < minBytes) {
        return false;
      }
      if (!Number.isFinite(declaredLen) && firstChunkLen > 0 && firstChunkLen < minBytes) {
        return false;
      }

      res.removeHeader('Content-Length');
      res.setHeader('Content-Encoding', selectedEncoding);
      res.setHeader('Vary', 'Accept-Encoding');

      compressStream = selectedEncoding === 'br'
        ? zlib.createBrotliCompress({
            params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 }
          })
        : zlib.createGzip({ level: 6 });

      compressStream.on('data', (chunk) => {
        origWrite(chunk);
      });
      compressStream.on('drain', () => {
        res.emit('drain');
      });
      compressStream.on('end', () => {
        origEnd();
      });
      compressStream.on('error', () => {
        try { origEnd(); } catch (_e) { /* ignore */ }
      });
      res.once('close', () => {
        if (compressStream && !compressStream.destroyed) {
          try { compressStream.destroy(); } catch (_e) { /* ignore */ }
        }
      });
      return true;
    }

    res.write = function compressedWrite(chunk, encoding, cb) {
      const len = Buffer.isBuffer(chunk) ? chunk.length : (typeof chunk === 'string' ? Buffer.byteLength(chunk, encoding) : 0);
      if (initStreamCompressIfEligible(len)) {
        return compressStream.write(chunk, encoding, cb);
      }
      return origWrite(chunk, encoding, cb);
    };

    res.end = function compressedEnd(chunk, encoding, cb) {
      if (typeof chunk === 'function') {
        cb = chunk;
        chunk = undefined;
        encoding = undefined;
      } else if (typeof encoding === 'function') {
        cb = encoding;
        encoding = undefined;
      }
      const len = Buffer.isBuffer(chunk) ? chunk.length : (typeof chunk === 'string' ? Buffer.byteLength(chunk, encoding) : 0);
      if (initStreamCompressIfEligible(len)) {
        if (cb) compressStream.once('end', cb);
        if (chunk !== undefined) {
          compressStream.end(chunk, encoding);
        } else {
          compressStream.end();
        }
        return res;
      }
      return origEnd(chunk, encoding, cb);
    };

    res.send = function compressedSend(body) {
      if (
        res.headersSent ||
        res.getHeader('Content-Encoding') ||
        res.statusCode < 200 ||
        res.statusCode === 204 ||
        res.statusCode === 206 ||
        res.statusCode === 304
      ) {
        streamDecisionMade = true;
        return origSend(body);
      }
      const ctype = String(res.getHeader('Content-Type') || '');
      if (ctype && !COMPRESSIBLE_CONTENT_TYPE_RE.test(ctype)) {
        streamDecisionMade = true;
        return origSend(body);
      }
      let buf = null;
      if (Buffer.isBuffer(body)) {
        buf = body;
      } else if (typeof body === 'string') {
        buf = Buffer.from(body, 'utf8');
      } else {
        streamDecisionMade = true;
        return origSend(body);
      }
      if (buf.length < minBytes) {
        streamDecisionMade = true;
        return origSend(body);
      }
      try {
        const compressed = selectedEncoding === 'br'
          ? zlib.brotliCompressSync(buf, {
              params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 }
            })
          : zlib.gzipSync(buf, { level: 6 });
        if (compressed.length >= buf.length) {
          streamDecisionMade = true;
          return origSend(body);
        }
        streamDecisionMade = true;
        res.setHeader('Content-Encoding', selectedEncoding);
        res.setHeader('Vary', 'Accept-Encoding');
        res.setHeader('Content-Length', compressed.length);
        return origSend(compressed);
      } catch (_e) {
        streamDecisionMade = true;
        return origSend(body);
      }
    };
    return next();
  };
}

/**
 * Ensures a file inside a given base directory cannot escape via .. or symlinks.
 */
function resolveSafeChildFile(baseDir, fileName) {
  const cleanName = path.basename(String(fileName || ''));
  if (!cleanName || cleanName === '.' || cleanName === '..' || WINDOWS_RESERVED_NAME_RE.test(cleanName)) {
    return null;
  }
  const baseReal = resolveRealPathSafe(baseDir) || path.resolve(baseDir);
  const candidate = path.resolve(baseReal, cleanName);
  const rel = path.relative(baseReal, candidate);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  const realCandidate = resolveRealPathSafe(candidate);
  if (!realCandidate) return null;
  const realRel = path.relative(baseReal, realCandidate);
  if (!realRel || realRel.startsWith('..') || path.isAbsolute(realRel)) return null;
  return realCandidate;
}

module.exports = {
  isSuspiciousRequestPath,
  hasValidImageMagicBytes,
  resolveRealPathSafe,
  resolveSafeChildFile,
  createSecurityMiddleware,
  createCompressionMiddleware
};
