'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { readZipEntries } = require('./zip-archive');
const { getSetting, setSetting } = require('./db');

const DEFAULT_THEME_ID = 'default';
const THEME_ID_RE = /^[a-z0-9][a-z0-9_-]{1,60}$/;
const MAX_THEME_ARCHIVE_BYTES = 25 * 1024 * 1024; // 25 MB upload limit
const MAX_THEME_UNCOMPRESSED_BYTES = 50 * 1024 * 1024; // 50 MB total extracted limit
const MAX_THEME_FILES = 500;

const BUILTIN_THEMES = Object.freeze([
  Object.freeze({
    id: 'straha-green',
    name: 'الواجهة الثانية - الخضراء',
    description: 'تصميم داكن بلمسات خضراء نيون، شريط تنبيه متحرك، أزرار البث المباشر والتطبيق، صفوف «الأحدث» وشريط تنقل سفلي للجوال.',
    previewImage: 'preview.jpg'
  }),
  Object.freeze({
    id: 'theme-prism-v3',
    name: 'الواجهة الثالثة (الطيف)',
    description: 'تصميم طيفي مشرق بتدرجات ناعمة (خوخي، ذهبي، نعناعي ولافندر)، نصوص داكنة عالية التباين، هيدر متوازن بصف واحد، وأداء فائق الخفة للجوال.',
    previewImage: 'preview.svg'
  })
]);

const BUILTIN_THEME_MAP = new Map(BUILTIN_THEMES.map((t) => [t.id, t]));

const ALLOWED_THEME_EXT_RE = /\.(html?|css|js|mjs|json|svg|png|jpe?g|webp|gif|ico|woff2?|ttf|otf|map|txt|webmanifest)$/i;
const DANGEROUS_EXT_RE = /\.(exe|dll|bat|cmd|ps1|sh|vbs|msi|com|scr|php|phtml|cjs|node|py|rb|pl|jar)$/i;
const PREVIEW_IMAGE_RE = /^(preview|screenshot|thumb|thumbnail|cover|banner)\.(png|jpe?g|webp|gif)$/i;
const OS_JUNK_ENTRY_RE = /(^|\/)(__MACOSX\/|\.DS_Store$|Thumbs\.db$|desktop\.ini$)/i;

function getBuiltinThemeMeta(rawId) {
  return BUILTIN_THEME_MAP.get(String(rawId || '').trim()) || null;
}

function isBuiltinThemeId(rawId) {
  const id = String(rawId || '').trim();
  return id === DEFAULT_THEME_ID || BUILTIN_THEME_MAP.has(id);
}

function isValidThemeId(rawId) {
  const id = String(rawId || '').trim();
  return id === DEFAULT_THEME_ID || THEME_ID_RE.test(id);
}

function isZipSignature(buf) {
  return Buffer.isBuffer(buf) && buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && (buf[2] === 0x03 || buf[2] === 0x05 || buf[2] === 0x07);
}

function resolveThemeDir(themesRootDir, themeId, builtinThemesRootDir = '') {
  const safeId = String(themeId || '').trim();
  if (!THEME_ID_RE.test(safeId) || safeId === DEFAULT_THEME_ID) {
    return null;
  }
  if (BUILTIN_THEME_MAP.has(safeId) && builtinThemesRootDir) {
    const builtinRoot = path.resolve(builtinThemesRootDir);
    const builtinFull = path.resolve(builtinRoot, safeId);
    if (builtinFull.startsWith(builtinRoot + path.sep) && fs.existsSync(builtinFull)) {
      return builtinFull;
    }
  }
  const root = path.resolve(themesRootDir);
  const full = path.resolve(root, safeId);
  if (!full.startsWith(root + path.sep)) {
    return null;
  }
  if (fs.existsSync(full)) {
    return full;
  }
  return full;
}

function resolveThemeAssetPath(themesRootDir, themeId, relSubPath, builtinThemesRootDir = '') {
  const themeDir = resolveThemeDir(themesRootDir, themeId, builtinThemesRootDir);
  if (!themeDir) return null;
  const cleaned = String(relSubPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!cleaned || cleaned.includes('\0')) return null;
  const segments = cleaned.split('/');
  if (segments.some((seg) => !seg || seg === '.' || seg === '..' || seg.startsWith('.'))) {
    return null;
  }
  const full = path.resolve(themeDir, ...segments);
  if (!full.startsWith(themeDir + path.sep)) {
    return null;
  }
  if (fs.existsSync(full) && fs.existsSync(themeDir)) {
    try {
      const realRoot = fs.realpathSync(themeDir);
      const realFull = fs.realpathSync(full);
      if (!realFull.startsWith(realRoot + path.sep)) {
        return null;
      }
    } catch (_e) {
      return null;
    }
  }
  return full;
}

function sanitizeZipRelativePath(rawName) {
  const raw = String(rawName || '').trim();
  if (!raw || raw.includes('\0') || raw.includes('\\')) {
    throw new Error(`مسار غير آمن داخل حزمة الواجهة: ${raw}`);
  }
  if (/^[a-zA-Z]:/.test(raw) || raw.startsWith('/')) {
    throw new Error(`مسار مطلق غير مسموح به داخل حزمة الواجهة: ${raw}`);
  }
  const parts = raw.split('/').filter((p) => p.length > 0);
  if (parts.length === 0) return '';
  for (const part of parts) {
    if (part === '.' || part === '..' || part.startsWith('.')) {
      throw new Error(`محاولة تجاوز مسار (Path Traversal) مرفوضة داخل حزمة الواجهة: ${raw}`);
    }
  }
  return parts.join('/');
}

function generateThemeSlug(nameHint, fallbackBase) {
  const ascii = String(nameHint || fallbackBase || 'custom')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 26);
  const rand = crypto.randomBytes(3).toString('hex');
  return `theme-${ascii || 'custom'}-${rand}`;
}

function looksLikeValidHtml(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return false;
  // Reject binary payloads containing NUL bytes
  const sampleLen = Math.min(buf.length, 4096);
  for (let i = 0; i < sampleLen; i += 1) {
    if (buf[i] === 0x00) return false;
  }
  const text = buf.subarray(0, Math.min(buf.length, 16384)).toString('utf8').toLowerCase();
  return /<!doctype\s+html|<html[\s>]|<head[\s>]|<body[\s>]|<main[\s>]|<div[\s>]|<section[\s>]/i.test(text);
}

function getActiveThemeId(db) {
  const raw = String(getSetting(db, 'active_theme_id', DEFAULT_THEME_ID) || DEFAULT_THEME_ID).trim();
  return isValidThemeId(raw) ? raw : DEFAULT_THEME_ID;
}

function formatDefaultTheme(activeThemeId) {
  return {
    id: DEFAULT_THEME_ID,
    name: 'الواجهة الافتراضية',
    description: 'الواجهة الرسمية الخفيفة والسريعة لاستراحة الكامل (أقسام رئيسية، مشغل مدمج، وبث مباشر).',
    isDefault: true,
    isBuiltin: true,
    isActive: activeThemeId === DEFAULT_THEME_ID,
    canDelete: false,
    sourceType: 'builtin',
    originalFilename: 'public/index.html',
    previewImage: '',
    previewUrl: '',
    previewPageUrl: '/?previewTheme=default',
    filesCount: 1,
    sizeBytes: 0,
    createdBy: 'النظام',
    createdAt: '',
    hasFilesOnDisk: true
  };
}

function formatBuiltinTheme(meta, themesRootDir, activeThemeId, builtinThemesRootDir = '') {
  const themeDir = resolveThemeDir(themesRootDir, meta.id, builtinThemesRootDir);
  const indexExists = Boolean(themeDir && fs.existsSync(path.join(themeDir, 'index.html')));
  const previewImage = String(meta.previewImage || '').trim();
  const previewExists = Boolean(previewImage && themeDir && fs.existsSync(path.join(themeDir, previewImage)));
  const previewUrl = previewExists
    ? `/themes/${encodeURIComponent(meta.id)}/${previewImage.split('/').map(encodeURIComponent).join('/')}`
    : '';
  return {
    id: meta.id,
    name: meta.name,
    description: meta.description,
    isDefault: false,
    isBuiltin: true,
    isActive: activeThemeId === meta.id,
    canDelete: false,
    sourceType: 'builtin',
    originalFilename: `public/themes/${meta.id}/`,
    previewImage,
    previewUrl,
    previewPageUrl: `/?previewTheme=${encodeURIComponent(meta.id)}`,
    filesCount: 4,
    sizeBytes: 0,
    createdBy: 'النظام',
    createdAt: '',
    hasFilesOnDisk: indexExists
  };
}

function formatCustomThemeRow(row, themesRootDir, activeThemeId) {
  const themeDir = resolveThemeDir(themesRootDir, row.id);
  const indexExists = Boolean(themeDir && fs.existsSync(path.join(themeDir, 'index.html')));
  const isActive = activeThemeId === row.id;
  const previewImage = String(row.preview_image || '').trim();
  const previewUrl = previewImage && themeDir && fs.existsSync(path.join(themeDir, previewImage))
    ? `/themes/${encodeURIComponent(row.id)}/${previewImage.split('/').map(encodeURIComponent).join('/')}`
    : '';
  return {
    id: String(row.id),
    name: String(row.name || row.id),
    description: String(row.description || ''),
    isDefault: false,
    isBuiltin: false,
    isActive,
    canDelete: !isActive,
    sourceType: String(row.source_type || 'zip'),
    originalFilename: String(row.original_filename || ''),
    previewImage,
    previewUrl,
    previewPageUrl: `/?previewTheme=${encodeURIComponent(row.id)}`,
    filesCount: Number(row.files_count || 1),
    sizeBytes: Number(row.size_bytes || 0),
    createdBy: String(row.created_by || 'الإدارة'),
    createdAt: String(row.created_at || ''),
    hasFilesOnDisk: indexExists
  };
}

function listInstalledThemes(db, themesRootDir, builtinThemesRootDir = '') {
  const activeThemeId = getActiveThemeId(db);
  const rows = db.prepare(`
    SELECT id, name, description, source_type, original_filename, preview_image, files_count, size_bytes, created_by, created_at
    FROM portal_themes
    ORDER BY created_at DESC, id DESC
  `).all();

  const builtinExtras = BUILTIN_THEMES
    .map((meta) => formatBuiltinTheme(meta, themesRootDir, activeThemeId, builtinThemesRootDir))
    .filter((t) => t.hasFilesOnDisk);

  const customThemes = rows
    .filter((r) => !BUILTIN_THEME_MAP.has(String(r.id)))
    .map((r) => formatCustomThemeRow(r, themesRootDir, activeThemeId));

  // If active theme was deleted or missing on disk, treat default as effective active
  const activeExists =
    activeThemeId === DEFAULT_THEME_ID
    || builtinExtras.some((t) => t.id === activeThemeId && t.hasFilesOnDisk)
    || customThemes.some((t) => t.id === activeThemeId && t.hasFilesOnDisk);
  const effectiveActiveId = activeExists ? activeThemeId : DEFAULT_THEME_ID;
  const themes = [
    formatDefaultTheme(effectiveActiveId),
    ...builtinExtras.map((t) => ({
      ...t,
      isActive: t.id === effectiveActiveId,
      canDelete: false
    })),
    ...customThemes.map((t) => ({
      ...t,
      isActive: t.id === effectiveActiveId,
      canDelete: t.id !== effectiveActiveId
    }))
  ];

  return {
    activeThemeId: effectiveActiveId,
    themes
  };
}

function installThemeFromBuffer(db, themesRootDir, rawBuffer, originalFileName = 'theme.zip', options = {}) {
  const buf = Buffer.isBuffer(rawBuffer) ? rawBuffer : Buffer.from(rawBuffer || []);
  if (buf.length === 0) {
    throw new Error('ملف الواجهة المرفوع فارغ.');
  }
  if (buf.length > MAX_THEME_ARCHIVE_BYTES) {
    throw new Error('حجم ملف الواجهة يتجاوز الحد المسموح (25MB).');
  }

  const safeOrigName = path.basename(String(originalFileName || 'theme.zip')).replace(/[\x00-\x1f<>:"/\\|?*]+/g, '_').slice(0, 140) || 'theme.zip';
  const lowerOrig = safeOrigName.toLowerCase();
  const isZip = isZipSignature(buf) || lowerOrig.endsWith('.zip');
  const isHtml = !isZip && /\.(html?|htm)$/i.test(lowerOrig);

  if (!isZip && !isHtml) {
    throw new Error('صيغة الملف غير مدعومة — يرجى رفع حزمة واجهة بصيغة .zip أو ملف .html مستقل.');
  }

  const filesToWrite = [];
  let previewImageRel = '';
  let totalUncompressed = 0;

  if (isHtml) {
    if (!looksLikeValidHtml(buf)) {
      throw new Error('ملف HTML المرفوع غير صالح أو تالف.');
    }
    filesToWrite.push({ relPath: 'index.html', data: buf });
    totalUncompressed = buf.length;
  } else {
    let entries;
    try {
      entries = readZipEntries(buf, { tolerant: false });
    } catch (zipErr) {
      throw new Error(`تعذر قراءة حزمة ZIP: ${zipErr.message || 'الملف تالف أو غير صالح'}`);
    }

    const rawFiles = [];
    for (const entry of entries) {
      if (entry.isDir) continue;
      if (OS_JUNK_ENTRY_RE.test(entry.name)) continue;
      const safeRel = sanitizeZipRelativePath(entry.name);
      if (!safeRel) continue;
      rawFiles.push({ relPath: safeRel, data: entry.data });
    }

    if (rawFiles.length === 0) {
      throw new Error('حزمة ZIP فارغة ولا تحتوي على ملفات واجهة صالحة.');
    }
    if (rawFiles.length > MAX_THEME_FILES) {
      throw new Error(`عدد الملفات داخل الحزمة (${rawFiles.length}) يتجاوز الحد الأقصى المسموح (${MAX_THEME_FILES}).`);
    }

    // Strip a single shared top-level wrapper folder (e.g. my-theme/index.html -> index.html)
    const firstSegments = new Set(rawFiles.map((f) => f.relPath.split('/')[0]));
    const allNested = rawFiles.every((f) => f.relPath.includes('/'));
    const stripPrefix = firstSegments.size === 1 && allNested ? `${Array.from(firstSegments)[0]}/` : '';

    let hasRootIndexHtml = false;
    for (const file of rawFiles) {
      let rel = stripPrefix && file.relPath.startsWith(stripPrefix)
        ? file.relPath.slice(stripPrefix.length)
        : file.relPath;
      if (!rel) continue;

      if (DANGEROUS_EXT_RE.test(rel)) {
        throw new Error(`تم رفض الحزمة لاحتوائها على ملف تنفيذي أو برمجي غير مسموح به: ${rel}`);
      }
      if (!ALLOWED_THEME_EXT_RE.test(rel)) {
        continue;
      }

      if (rel.toLowerCase() === 'index.html' || rel.toLowerCase() === 'index.htm') {
        rel = 'index.html';
        if (!looksLikeValidHtml(file.data)) {
          throw new Error('ملف index.html داخل الحزمة غير صالح أو فارغ.');
        }
        hasRootIndexHtml = true;
      }

      totalUncompressed += file.data.length;
      if (totalUncompressed > MAX_THEME_UNCOMPRESSED_BYTES) {
        throw new Error('الحجم الإجمالي لملفات الواجهة بعد فك الضغط يتجاوز 50MB.');
      }

      if (!previewImageRel && PREVIEW_IMAGE_RE.test(path.posix.basename(rel))) {
        previewImageRel = rel;
      }

      filesToWrite.push({ relPath: rel, data: file.data });
    }

    if (!hasRootIndexHtml) {
      throw new Error('حزمة الواجهة غير صالحة: يجب أن تحتوي على ملف index.html صالح في الجذر.');
    }
  }

  const baseDisplayName = safeOrigName.replace(/\.(zip|html?)$/i, '').replace(/[_-]+/g, ' ').trim();
  const displayName = String(options.name || '').trim().slice(0, 80) || baseDisplayName || 'واجهة مخصصة';
  const description = String(options.description || '').trim().slice(0, 220)
    || (isZip ? `حزمة واجهة مخصصة (${filesToWrite.length} ملف)` : 'واجهة HTML مستقلة مرفوعة');
  const createdBy = String(options.createdBy || 'الإدارة').trim().slice(0, 64);

  const themeId = generateThemeSlug(displayName, baseDisplayName);
  const resolvedRoot = path.resolve(themesRootDir);
  fs.mkdirSync(resolvedRoot, { recursive: true });
  const targetDir = resolveThemeDir(resolvedRoot, themeId);
  if (!targetDir) {
    throw new Error('تعذر إنشاء مسار آمن لحفظ الواجهة.');
  }

  try {
    fs.mkdirSync(targetDir, { recursive: true });
    for (const f of filesToWrite) {
      const destPath = path.resolve(targetDir, ...f.relPath.split('/'));
      if (!destPath.startsWith(targetDir + path.sep)) {
        throw new Error(`تم حظر مسار كتابة خارج مجلد الواجهة: ${f.relPath}`);
      }
      fs.mkdirSync(path.dirname(destPath), { recursive: true });
      fs.writeFileSync(destPath, f.data);
    }

    db.prepare(`
      INSERT INTO portal_themes (
        id, name, description, source_type, original_filename, preview_image, files_count, size_bytes, created_by
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      themeId,
      displayName,
      description,
      isZip ? 'zip' : 'html',
      safeOrigName,
      previewImageRel,
      filesToWrite.length,
      totalUncompressed,
      createdBy
    );
  } catch (err) {
    try { fs.rmSync(targetDir, { recursive: true, force: true }); } catch (_e) { /* ignore */ }
    throw err;
  }

  const row = db.prepare('SELECT * FROM portal_themes WHERE id = ?').get(themeId);
  return formatCustomThemeRow(row, resolvedRoot, getActiveThemeId(db));
}

function activateTheme(db, themesRootDir, rawThemeId, builtinThemesRootDir = '') {
  const themeId = String(rawThemeId || '').trim();
  if (!isValidThemeId(themeId)) {
    throw new Error('معرّف الواجهة غير صالح.');
  }

  if (themeId === DEFAULT_THEME_ID) {
    setSetting(db, 'active_theme_id', DEFAULT_THEME_ID);
    return {
      ok: true,
      activeThemeId: DEFAULT_THEME_ID,
      theme: formatDefaultTheme(DEFAULT_THEME_ID)
    };
  }

  const builtinMeta = getBuiltinThemeMeta(themeId);
  if (builtinMeta) {
    const builtinDir = resolveThemeDir(themesRootDir, themeId, builtinThemesRootDir);
    if (!builtinDir || !fs.existsSync(path.join(builtinDir, 'index.html'))) {
      throw new Error('ملفات الواجهة الجاهزة المطلوبة غير موجودة على القرص.');
    }
    setSetting(db, 'active_theme_id', themeId);
    return {
      ok: true,
      activeThemeId: themeId,
      theme: formatBuiltinTheme(builtinMeta, themesRootDir, themeId, builtinThemesRootDir)
    };
  }

  const row = db.prepare('SELECT * FROM portal_themes WHERE id = ?').get(themeId);
  if (!row) {
    throw new Error('الواجهة المطلوبة غير موجودة في قاعدة البيانات.');
  }
  const themeDir = resolveThemeDir(themesRootDir, themeId);
  if (!themeDir || !fs.existsSync(path.join(themeDir, 'index.html'))) {
    throw new Error('ملف index.html للواجهة المطلوبة غير موجود على القرص.');
  }

  setSetting(db, 'active_theme_id', themeId);
  return {
    ok: true,
    activeThemeId: themeId,
    theme: formatCustomThemeRow(row, themesRootDir, themeId)
  };
}

function deleteTheme(db, themesRootDir, rawThemeId) {
  const themeId = String(rawThemeId || '').trim();
  if (themeId === DEFAULT_THEME_ID || BUILTIN_THEME_MAP.has(themeId)) {
    throw new Error('لا يمكن حذف الواجهات الجاهزة المدمجة في النظام.');
  }
  if (!THEME_ID_RE.test(themeId)) {
    throw new Error('معرّف الواجهة غير صالح.');
  }

  const activeThemeId = getActiveThemeId(db);
  if (activeThemeId === themeId) {
    throw new Error('لا يمكن حذف الواجهة المفعّلة حالياً — قم بتفعيل واجهة أخرى أولاً.');
  }

  const row = db.prepare('SELECT id, name FROM portal_themes WHERE id = ?').get(themeId);
  if (!row) {
    throw new Error('الواجهة غير موجودة.');
  }

  db.prepare('DELETE FROM portal_themes WHERE id = ?').run(themeId);
  const themeDir = resolveThemeDir(themesRootDir, themeId);
  if (themeDir && fs.existsSync(themeDir)) {
    fs.rmSync(themeDir, { recursive: true, force: true });
  }

  return { ok: true, id: themeId, name: String(row.name || themeId) };
}

function injectBaseHrefForTheme(html, themeId) {
  const raw = String(html || '');
  if (/<base\s+href=/i.test(raw)) return raw;
  const baseTag = `<base href="/themes/${encodeURIComponent(themeId)}/" />`;
  if (/<head[^>]*>/i.test(raw)) {
    return raw.replace(/<head([^>]*)>/i, `<head$1>\n  ${baseTag}`);
  }
  return `${baseTag}\n${raw}`;
}

function resolvePortalIndexResponse(db, themesRootDir, publicDir, requestedThemeId = '') {
  const defaultFilePath = path.join(publicDir, 'index.html');
  const builtinThemesRootDir = path.join(publicDir, 'themes');
  const candidateId = String(requestedThemeId || '').trim() || getActiveThemeId(db);

  if (!candidateId || candidateId === DEFAULT_THEME_ID || !THEME_ID_RE.test(candidateId)) {
    return { isDefault: true, themeId: DEFAULT_THEME_ID, filePath: defaultFilePath, html: null };
  }

  const isBuiltin = BUILTIN_THEME_MAP.has(candidateId);
  const row = isBuiltin ? { id: candidateId } : db.prepare('SELECT id FROM portal_themes WHERE id = ?').get(candidateId);
  const themeDir = row ? resolveThemeDir(themesRootDir, candidateId, builtinThemesRootDir) : null;
  const indexPath = themeDir ? path.join(themeDir, 'index.html') : '';
  if (!row || !indexPath || !fs.existsSync(indexPath)) {
    return { isDefault: true, themeId: DEFAULT_THEME_ID, filePath: defaultFilePath, html: null };
  }

  const rawHtml = fs.readFileSync(indexPath, 'utf8');
  const html = injectBaseHrefForTheme(rawHtml, candidateId);
  return { isDefault: false, themeId: candidateId, filePath: indexPath, html };
}

module.exports = {
  DEFAULT_THEME_ID,
  BUILTIN_THEMES,
  THEME_ID_RE,
  MAX_THEME_ARCHIVE_BYTES,
  isBuiltinThemeId,
  isValidThemeId,
  resolveThemeDir,
  resolveThemeAssetPath,
  getActiveThemeId,
  listInstalledThemes,
  installThemeFromBuffer,
  activateTheme,
  deleteTheme,
  resolvePortalIndexResponse
};
