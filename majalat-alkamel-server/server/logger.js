'use strict';

const fs = require('fs');
const path = require('path');

const MAX_LOG_FILE_BYTES = 5 * 1024 * 1024; // 5 MB per rotated log file
const MAX_ROTATED_BACKUPS = 5;

function getDateStamp(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function formatIsoLocal(date = new Date()) {
  return date.toISOString();
}

function extractClientIp(req) {
  const raw = String(req?.socket?.remoteAddress || req?.ip || 'unknown');
  return raw.replace(/^::ffff:/, '');
}

function createLogger(logsDir) {
  const resolvedDir = path.resolve(logsDir);
  fs.mkdirSync(resolvedDir, { recursive: true });

  const counters = {
    totalRequests: 0,
    totalErrors: 0,
    blockedRequests: 0,
    lastErrorAt: null,
    lastErrorMessage: ''
  };

  function rotateIfNeeded(filePath) {
    try {
      if (!fs.existsSync(filePath)) return;
      const stat = fs.statSync(filePath);
      if (stat.size < MAX_LOG_FILE_BYTES) return;

      for (let i = MAX_ROTATED_BACKUPS - 1; i >= 1; i--) {
        const src = `${filePath}.${i}`;
        const dst = `${filePath}.${i + 1}`;
        if (fs.existsSync(src)) {
          try { fs.renameSync(src, dst); } catch (_e) { /* ignore */ }
        }
      }
      try { fs.renameSync(filePath, `${filePath}.1`); } catch (_e) { /* ignore */ }
    } catch (_e) {
      // Never crash request pipeline due to log rotation I/O
    }
  }

  function appendLine(channel, level, message, meta = null) {
    const now = new Date();
    const fileName = `${channel}-${getDateStamp(now)}.log`;
    const filePath = path.join(resolvedDir, fileName);
    rotateIfNeeded(filePath);

    let line = `[${formatIsoLocal(now)}] [${level}] ${String(message || '')}`;
    if (meta && typeof meta === 'object') {
      try {
        line += ` | ${JSON.stringify(meta)}`;
      } catch (_e) { /* ignore */ }
    }
    line += '\n';

    try {
      fs.appendFileSync(filePath, line, 'utf8');
    } catch (_e) {
      // Fallback safely without crashing the server
    }
    return filePath;
  }

  function info(message, meta = null, extraMeta = null) {
    if (typeof meta === 'string' && meta.trim()) {
      return appendLine('server', 'INFO', `${String(message || '')}: ${meta}`, extraMeta && typeof extraMeta === 'object' ? extraMeta : null);
    }
    return appendLine('server', 'INFO', message, meta);
  }

  function warn(message, meta = null, extraMeta = null) {
    if (typeof meta === 'string' && meta.trim()) {
      return appendLine('server', 'WARN', `${String(message || '')}: ${meta}`, extraMeta && typeof extraMeta === 'object' ? extraMeta : null);
    }
    return appendLine('server', 'WARN', message, meta);
  }

  function error(message, err = null, meta = null) {
    counters.totalErrors += 1;
    counters.lastErrorAt = formatIsoLocal();
    counters.lastErrorMessage = err ? String(err.message || err) : String(message || '');

    const payload = {
      ...(meta && typeof meta === 'object' ? meta : {}),
      ...(err ? {
        errorName: err.name || 'Error',
        errorMessage: err.message || String(err),
        stack: err.stack ? String(err.stack).split('\n').slice(0, 6).join(' | ') : undefined
      } : {})
    };
    return appendLine('error', 'ERROR', message, payload);
  }

  function security(message, meta = null) {
    counters.blockedRequests += 1;
    return appendLine('error', 'SECURITY', message, meta);
  }

  function access(req, res, durationMs) {
    counters.totalRequests += 1;
    const status = res.statusCode;
    const method = req.method;
    const url = req.originalUrl || req.url || '/';
    const ip = extractClientIp(req);
    const range = req.headers.range || '';
    const line = `${ip} "${method} ${url}" ${status} ${durationMs}ms${range ? ` range=${range}` : ''}`;
    return appendLine('access', status >= 500 ? 'ERROR' : status >= 400 ? 'WARN' : 'INFO', line);
  }

  function requestMiddleware() {
    return (req, res, next) => {
      const start = process.hrtime.bigint();
      res.on('finish', () => {
        const durationMs = Number(process.hrtime.bigint() - start) / 1e6;
        access(req, res, Number(durationMs.toFixed(1)));
      });
      next();
    };
  }

  function errorMiddleware() {
    return (err, req, res, next) => {
      if (!err) return next();

      // Handle malformed UTF-8 JSON body cleanly
      if (err.type === 'entity.parse.failed' || (err instanceof SyntaxError && err.status === 400)) {
        error('طلب JSON غير صالح من العميل', err, {
          ip: extractClientIp(req),
          method: req.method,
          path: req.originalUrl || req.url
        });
        if (!res.headersSent) {
          return res
            .status(400)
            .type('application/json; charset=utf-8')
            .json({
              ok: false,
              error: 'صيغة بيانات JSON غير صالحة. يرجى التحقق من الطلب بترميز UTF-8.'
            });
        }
        return undefined;
      }

      const status = Number.isInteger(err.status) && err.status >= 400 && err.status < 600
        ? err.status
        : 500;

      error('خطأ غير متوقع في الخادم', err, {
        ip: extractClientIp(req),
        method: req.method,
        path: req.originalUrl || req.url,
        status
      });

      if (res.headersSent) return next(err);

      if (String(req.originalUrl || '').startsWith('/api')) {
        return res
          .status(status)
          .type('application/json; charset=utf-8')
          .json({
            ok: false,
            error: status >= 500
              ? 'حدث خطأ داخلي في الخادم وتم تسجيله في ملفات السجل (Logs).'
              : (err.message || 'تعذر تنفيذ الطلب.')
          });
      }

      return res
        .status(status)
        .type('text/plain; charset=utf-8')
        .send(status >= 500 ? 'حدث خطأ داخلي في الخادم.' : (err.message || 'طلب غير صالح.'));
    };
  }

  function getLogStats() {
    let files = [];
    let totalBytes = 0;
    try {
      const names = fs.readdirSync(resolvedDir).filter((f) => f.endsWith('.log') || /\.log\.\d+$/.test(f));
      files = names.map((name) => {
        const full = path.join(resolvedDir, name);
        const st = fs.statSync(full);
        totalBytes += st.size;
        return {
          name,
          sizeBytes: st.size,
          modifiedAt: st.mtime.toISOString()
        };
      }).sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt));
    } catch (_e) { /* ignore */ }

    return {
      directory: resolvedDir,
      fileCount: files.length,
      totalBytes,
      latestFiles: files.slice(0, 6),
      totalRequests: counters.totalRequests,
      totalErrors: counters.totalErrors,
      blockedRequests: counters.blockedRequests,
      lastErrorAt: counters.lastErrorAt,
      lastErrorMessage: counters.lastErrorMessage
    };
  }

  return {
    logsDir: resolvedDir,
    info,
    warn,
    error,
    security,
    access,
    requestMiddleware,
    errorMiddleware,
    getLogStats
  };
}

module.exports = {
  createLogger,
  extractClientIp
};
