'use strict';

const fs = require('fs');
const path = require('path');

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

    // Enforce UTF-8 Arabic JSON Content-Type for all API routes
    if (String(req.path || '').startsWith('/api')) {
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
      if (String(req.path || '').startsWith('/api')) {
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
  resolveRealPathSafe,
  resolveSafeChildFile,
  createSecurityMiddleware
};
