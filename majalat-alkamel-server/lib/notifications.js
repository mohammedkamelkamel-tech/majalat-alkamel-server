'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { getSetting, setSetting, logActivity } = require('./db');
const { hasValidImageMagicBytes } = require('../server/security');

// ============================================================================
// Phase 12: Internal Notifications & Scheduled Popup Announcements Service
// ============================================================================

const VALID_LEVELS = new Set(['info', 'success', 'warning', 'urgent']);
const VALID_TYPES = new Set(['new_content', 'admin', 'system']);
const VALID_PRIORITIES = new Set(['normal', 'important']);

class AnnouncementValidationError extends Error {
  constructor(field, message) {
    super(message);
    this.name = 'AnnouncementValidationError';
    this.field = field || '';
  }
}

function normalizeAsciiDigits(raw) {
  return String(raw ?? '')
    .replace(/[\u0660-\u0669]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[\u06F0-\u06F9]/g, (d) => String(d.charCodeAt(0) - 0x06F0));
}

function sanitizeText(raw, maxLen = 400) {
  return String(raw || '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .trim()
    .slice(0, maxLen);
}

/**
 * Validates internal OR external http(s) URL for Theme 2 app promo banners/buttons.
 * Strictly blocks javascript:, data:, vbscript:, file:, protocol-relative //, and path traversal.
 */
function sanitizeAppPromoUrl(raw) {
  const clean = String(raw || '').trim();
  if (!clean) return '';
  if (clean.length > 500) {
    throw new AnnouncementValidationError('appPromoUrl', 'رابط التطبيق طويل جداً (الحد الأقصى 500 حرف).');
  }
  if (/[\u0000-\u001F\u007F\s]/.test(clean)) {
    throw new AnnouncementValidationError('appPromoUrl', 'رابط التطبيق يحتوي على مسافات أو رموز غير صالحة.');
  }
  const lower = clean.toLowerCase();
  if (
    lower.startsWith('javascript:') ||
    lower.startsWith('data:') ||
    lower.startsWith('vbscript:') ||
    lower.startsWith('file:') ||
    clean.startsWith('//')
  ) {
    throw new AnnouncementValidationError('appPromoUrl', 'بروتوكول الرابط غير مسموح به — استخدم رابط https:// أو رابط داخلي يبدأ بـ #/ أو /.');
  }
  if (clean.startsWith('#/')) {
    if (clean.includes('..') || !/^#\/[a-zA-Z0-9_\-/?=&.%]*$/.test(clean)) {
      throw new AnnouncementValidationError('appPromoUrl', 'صيغة الرابط الداخلي غير صالحة.');
    }
    return clean;
  }
  if (clean.startsWith('/')) {
    if (clean.includes('..') || !/^\/[a-zA-Z0-9_\-/?=&.%#]*$/.test(clean)) {
      throw new AnnouncementValidationError('appPromoUrl', 'صيغة المسار الداخلي غير صالحة.');
    }
    return clean;
  }
  if (lower.startsWith('https://') || lower.startsWith('http://')) {
    try {
      const parsed = new URL(clean);
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        throw new Error('bad protocol');
      }
      return parsed.toString();
    } catch (_e) {
      throw new AnnouncementValidationError('appPromoUrl', 'الرابط الخارجي غير صالح — تأكد من صيغته مثل https://play.google.com/...');
    }
  }
  throw new AnnouncementValidationError('appPromoUrl', 'يجب أن يبدأ رابط التطبيق بـ https:// أو http:// أو #/ أو /.');
}

/**
 * Strictly validates internal magazine links only (blocks javascript:, data:, external redirects, path traversal).
 * Examples of valid internal links:
 *   "#/", "#/section/5", "#/item/42", "#/featured", "#/exclusive", "#/favorites", "#/most_viewed", "/status"
 */
function validateInternalLink(raw) {
  const clean = String(raw || '').trim();
  if (!clean) return '';
  if (clean.length > 300) throw new AnnouncementValidationError('internalLink', 'الرابط الداخلي طويل جداً.');
  if (/[\u0000-\u001F\u007F\s]/.test(clean)) {
    throw new AnnouncementValidationError('internalLink', 'الرابط الداخلي يحتوي على رموز أو مسافات غير صالحة.');
  }
  if (clean.includes('..') || clean.startsWith('//')) {
    throw new AnnouncementValidationError('internalLink', 'الرابط الداخلي غير مسموح به.');
  }
  const lower = clean.toLowerCase();
  if (
    lower.startsWith('javascript:') ||
    lower.startsWith('data:') ||
    lower.startsWith('vbscript:') ||
    lower.startsWith('http://') ||
    lower.startsWith('https://')
  ) {
    throw new AnnouncementValidationError('internalLink', 'يُسمح فقط بالروابط الداخلية للمجلة (مثل #/section/1 أو #/item/5 أو #/featured).');
  }
  if (clean.startsWith('#/')) {
    if (!/^#\/[a-zA-Z0-9_\-/?=&.%]*$/.test(clean)) {
      throw new AnnouncementValidationError('internalLink', 'صيغة الرابط الداخلي غير صالحة.');
    }
    return clean;
  }
  if (clean.startsWith('/')) {
    if (!/^\/[a-zA-Z0-9_\-/?=&.%#]*$/.test(clean)) {
      throw new AnnouncementValidationError('internalLink', 'صيغة المسار الداخلي غير صالحة.');
    }
    return clean;
  }
  throw new AnnouncementValidationError('internalLink', 'يجب أن يبدأ الرابط الداخلي بـ #/ أو / (مثل #/section/1 أو #/featured).');
}

function sanitizeLocalImageUrl(raw) {
  const clean = String(raw || '').trim();
  if (!clean) return '';
  if (
    /^\/(uploads\/(announcements|banners|posters|avatars)\/[a-zA-Z0-9._%-]+|api\/(item-poster|section-poster|image)\/\d+(\?[^\s"<>]*)?)$/.test(clean) &&
    !clean.includes('..')
  ) {
    return clean;
  }
  return '';
}

function parseTimestampMs(raw, fieldName = 'startsAt', fieldLabel = 'وقت الجدولة') {
  if (raw === null || raw === undefined || raw === '' || raw === 0 || raw === '0') return 0;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw < 0) {
      throw new AnnouncementValidationError(fieldName, `قيمة حقل «${fieldLabel}» غير صالحة.`);
    }
    return Math.floor(raw);
  }
  const str = normalizeAsciiDigits(raw).trim();
  if (!str || str === '0') return 0;
  if (/^\d{10,16}$/.test(str)) {
    const n = Number.parseInt(str, 10);
    if (Number.isFinite(n) && n > 0) return str.length === 10 ? n * 1000 : n;
  }
  // Normalize "YYYY-MM-DD HH:mm[:ss]" -> "YYYY-MM-DDTHH:mm[:ss]" for reliable ISO parsing
  const isoCandidate = /^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}(?::\d{2})?$/.test(str)
    ? str.replace(/\s+/, 'T')
    : str;
  const parsed = Date.parse(isoCandidate);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new AnnouncementValidationError(
      fieldName,
      `تنسيق حقل «${fieldLabel}» غير صالح — استخدم صيغة التاريخ القياسية ISO مثل 2026-12-23T18:30.`
    );
  }
  return parsed;
}

function parseIntField(raw, fallback = 0) {
  if (raw === null || raw === undefined || raw === '') return fallback;
  const n = Number.parseInt(normalizeAsciiDigits(raw).trim(), 10);
  return Number.isFinite(n) ? n : fallback;
}

function computeAnnouncementLifecycleState(row, nowMs = Date.now()) {
  if (!row) return 'stopped';
  if (String(row.status) === 'stopped') return 'stopped';
  const startsAt = Number(row.starts_at_ms || 0);
  const endsAt = Number(row.ends_at_ms || 0);
  if (startsAt > 0 && startsAt > nowMs) return 'scheduled';
  if (endsAt > 0 && endsAt <= nowMs) return 'expired';
  return 'active';
}

const DEFAULT_PROMO_BANNER_LINES = [
  '📱 التطبيق الرسمي لاستراحة الكامل | تجربة أسرع على جوالك ✨',
  '🎬 أفلام، مسلسلات، بث مباشر وبودكاست في مكان واحد 🔥',
  '⚡ مجاني 100% بدون استهلاك باقة الإنترنت',
  '🔄 تحديث يومي تلقائي لأحدث الأفلام والمسلسلات والأقسام'
];

function parsePromoBannerLines(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) {
    return raw.map((s) => sanitizeText(s, 180)).filter(Boolean).slice(0, 12);
  }
  const str = String(raw || '').trim();
  if (!str) return [];
  if (str.startsWith('[')) {
    try {
      const parsed = JSON.parse(str);
      if (Array.isArray(parsed)) {
        return parsed.map((s) => sanitizeText(s, 180)).filter(Boolean).slice(0, 12);
      }
    } catch (_e) { /* fall through */ }
  }
  return str.split(/\r?\n/).map((s) => sanitizeText(s, 180)).filter(Boolean).slice(0, 12);
}

function createNotificationsService({ getDb, announcementsDir, getAnnouncementsDir, bannersDir, getBannersDir, broadcastEvent, logger }) {
  function db() {
    return getDb();
  }

  function resolveAnnouncementsDir() {
    if (typeof getAnnouncementsDir === 'function') {
      const dir = getAnnouncementsDir();
      if (dir) return path.resolve(dir);
    }
    return path.resolve(announcementsDir);
  }

  function resolveBannersDir() {
    if (typeof getBannersDir === 'function') {
      const dir = getBannersDir();
      if (dir) return path.resolve(dir);
    }
    if (bannersDir) return path.resolve(bannersDir);
    return path.resolve(path.dirname(resolveAnnouncementsDir()), 'banners');
  }

  function saveAnnouncementImage(dataUrl) {
    const raw = String(dataUrl || '').trim();
    const match = raw.match(/^data:image\/(png|jpeg|jpg|webp|gif);base64,([A-Za-z0-9+/=\s]+)$/i);
    if (!match) {
      throw new Error('صيغة صورة الإعلان غير مدعومة (استخدم PNG أو JPG أو WEBP أو GIF).');
    }
    const ext = match[1].toLowerCase() === 'jpeg' ? 'jpg' : match[1].toLowerCase();
    const buffer = Buffer.from(match[2].replace(/\s+/g, ''), 'base64');
    if (buffer.length === 0) throw new Error('صورة الإعلان فارغة.');
    if (buffer.length > 4 * 1024 * 1024) {
      throw new Error('حجم صورة الإعلان يتجاوز 4 ميجابايت.');
    }
    if (!hasValidImageMagicBytes(buffer, ext)) {
      throw new Error('محتوى صورة الإعلان غير صالح أو لا يطابق الصيغة المحددة.');
    }
    const baseDir = resolveAnnouncementsDir();
    fs.mkdirSync(baseDir, { recursive: true });
    const fileName = `ann_${Date.now()}_${crypto.randomBytes(6).toString('hex')}.${ext}`;
    const fullPath = path.resolve(baseDir, fileName);
    if (!fullPath.startsWith(baseDir + path.sep)) {
      throw new Error('مسار حفظ الصورة غير مصرح به.');
    }
    fs.writeFileSync(fullPath, buffer);
    return fileName;
  }

  function deleteAnnouncementImage(fileName) {
    if (!fileName) return;
    const baseDir = resolveAnnouncementsDir();
    const fullPath = path.resolve(baseDir, path.basename(String(fileName)));
    if (fullPath.startsWith(baseDir + path.sep) && fs.existsSync(fullPath)) {
      try { fs.unlinkSync(fullPath); } catch (_e) { /* ignore */ }
    }
  }

  function validatePromoBannerImageDataUrl(dataUrl) {
    const raw = String(dataUrl || '').trim();
    const match = raw.match(/^data:image\/(png|jpeg|jpg|webp|gif);base64,([A-Za-z0-9+/=\s]+)$/i);
    if (!match) {
      throw new AnnouncementValidationError('imageDataUrl', 'صيغة صورة البنر غير مدعومة (استخدم PNG أو JPG أو WEBP أو GIF).');
    }
    const ext = match[1].toLowerCase() === 'jpeg' ? 'jpg' : match[1].toLowerCase();
    const buffer = Buffer.from(match[2].replace(/\s+/g, ''), 'base64');
    if (buffer.length === 0) {
      throw new AnnouncementValidationError('imageDataUrl', 'ملف صورة البنر فارغ.');
    }
    if (buffer.length > 6 * 1024 * 1024) {
      throw new AnnouncementValidationError('imageDataUrl', 'حجم صورة البنر يتجاوز 6 ميجابايت.');
    }
    if (!hasValidImageMagicBytes(buffer, ext)) {
      throw new AnnouncementValidationError('imageDataUrl', 'محتوى صورة البنر غير صالح أو لا يطابق صيغة الصورة المحددة.');
    }
    return { ext, buffer };
  }

  function savePromoBannerImage(dataUrl) {
    const { ext, buffer } = validatePromoBannerImageDataUrl(dataUrl);
    const baseDir = resolveBannersDir();
    fs.mkdirSync(baseDir, { recursive: true });
    const fileName = `banner_${Date.now()}_${crypto.randomBytes(6).toString('hex')}.${ext}`;
    const fullPath = path.resolve(baseDir, fileName);
    if (!fullPath.startsWith(baseDir + path.sep)) {
      throw new AnnouncementValidationError('imageDataUrl', 'مسار حفظ صورة البنر غير مصرح به.');
    }
    fs.writeFileSync(fullPath, buffer);
    return fileName;
  }

  function deletePromoBannerImage(fileName) {
    if (!fileName) return;
    const baseDir = resolveBannersDir();
    const fullPath = path.resolve(baseDir, path.basename(String(fileName)));
    if (fullPath.startsWith(baseDir + path.sep) && fs.existsSync(fullPath)) {
      try { fs.unlinkSync(fullPath); } catch (_e) { /* ignore */ }
    }
  }

  function getNotificationSettings() {
    const database = db();
    if (!database) {
      return {
        notificationsEnabled: true,
        notifyOnNewContent: true,
        notifyOnAutoScan: true,
        popupsEnabled: true,
        popupDefaultCooldownMinutes: 1440,
        popupDefaultMaxShows: 1,
        retentionLimit: 200,
        showAppPromoCard: true,
        showAppHeroCta: true,
        showAppWideBanner: true,
        appPromoUrl: '',
        showPromoBannerSlider: true,
        promoBannerIntervalSec: 5,
        promoBannerLines: [...DEFAULT_PROMO_BANNER_LINES]
      };
    }
    const customLines = parsePromoBannerLines(getSetting(database, 'promo_banner_lines_json', ''));
    return {
      notificationsEnabled: getSetting(database, 'notifications_enabled', '1') !== '0',
      notifyOnNewContent: getSetting(database, 'notify_on_new_content', '1') !== '0',
      notifyOnAutoScan: getSetting(database, 'notify_on_auto_scan', '1') !== '0',
      popupsEnabled: getSetting(database, 'popups_enabled', '1') !== '0',
      popupDefaultCooldownMinutes: Math.max(0, Math.min(43200, Number.parseInt(getSetting(database, 'popup_default_cooldown_minutes', '1440'), 10) || 1440)),
      popupDefaultMaxShows: Math.max(1, Math.min(20, Number.parseInt(getSetting(database, 'popup_default_max_shows', '1'), 10) || 1)),
      retentionLimit: Math.max(20, Math.min(1000, Number.parseInt(getSetting(database, 'notifications_retention_limit', '200'), 10) || 200)),
      showAppPromoCard: getSetting(database, 'show_app_promo_card', '1') !== '0',
      showAppHeroCta: getSetting(database, 'show_app_hero_cta', '1') !== '0',
      showAppWideBanner: getSetting(database, 'show_app_wide_banner', '1') !== '0',
      appPromoUrl: getSetting(database, 'app_promo_url', ''),
      showPromoBannerSlider: getSetting(database, 'show_promo_banner_slider', '1') !== '0',
      promoBannerIntervalSec: Math.max(2, Math.min(60, Number.parseInt(getSetting(database, 'promo_banner_interval_sec', '5'), 10) || 5)),
      promoBannerLines: customLines.length ? customLines : [...DEFAULT_PROMO_BANNER_LINES],
      promoBannerLinesCustom: customLines
    };
  }

  function updateNotificationSettings(updates = {}, actorName = 'admin') {
    const database = db();
    if (!database) return getNotificationSettings();
    if (updates.notificationsEnabled !== undefined) {
      setSetting(database, 'notifications_enabled', updates.notificationsEnabled ? '1' : '0');
    }
    if (updates.notifyOnNewContent !== undefined) {
      setSetting(database, 'notify_on_new_content', updates.notifyOnNewContent ? '1' : '0');
    }
    if (updates.notifyOnAutoScan !== undefined) {
      setSetting(database, 'notify_on_auto_scan', updates.notifyOnAutoScan ? '1' : '0');
    }
    if (updates.popupsEnabled !== undefined) {
      setSetting(database, 'popups_enabled', updates.popupsEnabled ? '1' : '0');
    }
    if (updates.popupDefaultCooldownMinutes !== undefined) {
      const v = Math.max(0, Math.min(43200, parseIntField(updates.popupDefaultCooldownMinutes, 0)));
      setSetting(database, 'popup_default_cooldown_minutes', String(v));
    }
    if (updates.popupDefaultMaxShows !== undefined) {
      const v = Math.max(1, Math.min(20, parseIntField(updates.popupDefaultMaxShows, 1)));
      setSetting(database, 'popup_default_max_shows', String(v));
    }
    if (updates.retentionLimit !== undefined) {
      const v = Math.max(20, Math.min(1000, parseIntField(updates.retentionLimit, 200)));
      setSetting(database, 'notifications_retention_limit', String(v));
    }
    if (updates.showAppPromoCard !== undefined) {
      setSetting(database, 'show_app_promo_card', updates.showAppPromoCard ? '1' : '0');
    }
    if (updates.showAppHeroCta !== undefined) {
      setSetting(database, 'show_app_hero_cta', updates.showAppHeroCta ? '1' : '0');
    }
    if (updates.showAppWideBanner !== undefined) {
      setSetting(database, 'show_app_wide_banner', updates.showAppWideBanner ? '1' : '0');
    }
    if (updates.appPromoUrl !== undefined) {
      const safeUrl = sanitizeAppPromoUrl(updates.appPromoUrl);
      setSetting(database, 'app_promo_url', safeUrl);
    }
    if (updates.showPromoBannerSlider !== undefined) {
      setSetting(database, 'show_promo_banner_slider', updates.showPromoBannerSlider ? '1' : '0');
    }
    if (updates.promoBannerIntervalSec !== undefined) {
      const sec = Math.max(2, Math.min(60, parseIntField(updates.promoBannerIntervalSec, 5)));
      setSetting(database, 'promo_banner_interval_sec', String(sec));
    }
    if (updates.promoBannerLines !== undefined) {
      const parsedLines = parsePromoBannerLines(updates.promoBannerLines);
      setSetting(database, 'promo_banner_lines_json', parsedLines.length ? JSON.stringify(parsedLines) : '');
    }
    try {
      logActivity(database, actorName, 'تحديث إعدادات الإشعارات', 'تم حفظ إعدادات الإشعارات والإعلانات المنبثقة وبانرات التطبيق');
    } catch (_e) { /* ignore */ }
    return getNotificationSettings();
  }

  function getViewerPreferences(viewerKey) {
    const database = db();
    const defaults = {
      enabled: true,
      newContentEnabled: true,
      adminNoticesEnabled: true,
      popupsEnabled: true,
      soundEnabled: false
    };
    if (!database || !viewerKey) return defaults;
    const row = database.prepare('SELECT * FROM notification_preferences WHERE viewer_key = ?').get(viewerKey);
    if (!row) return defaults;
    return {
      enabled: Boolean(row.enabled),
      newContentEnabled: Boolean(row.new_content_enabled),
      adminNoticesEnabled: Boolean(row.admin_notices_enabled),
      popupsEnabled: Boolean(row.popups_enabled),
      soundEnabled: Boolean(row.sound_enabled)
    };
  }

  function saveViewerPreferences(viewerKey, raw = {}) {
    const database = db();
    if (!database || !viewerKey) return getViewerPreferences(viewerKey);
    const current = getViewerPreferences(viewerKey);
    const next = {
      enabled: raw.enabled !== undefined ? Boolean(raw.enabled) : current.enabled,
      newContentEnabled: raw.newContentEnabled !== undefined ? Boolean(raw.newContentEnabled) : current.newContentEnabled,
      adminNoticesEnabled: raw.adminNoticesEnabled !== undefined ? Boolean(raw.adminNoticesEnabled) : current.adminNoticesEnabled,
      popupsEnabled: raw.popupsEnabled !== undefined ? Boolean(raw.popupsEnabled) : current.popupsEnabled,
      soundEnabled: raw.soundEnabled !== undefined ? Boolean(raw.soundEnabled) : current.soundEnabled
    };
    database.prepare(`
      INSERT INTO notification_preferences (
        viewer_key, enabled, new_content_enabled, admin_notices_enabled, popups_enabled, sound_enabled, updated_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(viewer_key) DO UPDATE SET
        enabled = excluded.enabled,
        new_content_enabled = excluded.new_content_enabled,
        admin_notices_enabled = excluded.admin_notices_enabled,
        popups_enabled = excluded.popups_enabled,
        sound_enabled = excluded.sound_enabled,
        updated_at_ms = excluded.updated_at_ms
    `).run(
      viewerKey,
      next.enabled ? 1 : 0,
      next.newContentEnabled ? 1 : 0,
      next.adminNoticesEnabled ? 1 : 0,
      next.popupsEnabled ? 1 : 0,
      next.soundEnabled ? 1 : 0,
      Date.now()
    );
    return next;
  }

  function serializeNotification(row, isRead = false) {
    return {
      id: Number(row.id),
      type: row.type || 'admin',
      title: row.title || '',
      body: row.body || '',
      level: row.level || 'info',
      internalLink: row.internal_link || '',
      imageUrl: sanitizeLocalImageUrl(row.image_url || ''),
      sectionId: row.section_id ? Number(row.section_id) : null,
      itemId: row.item_id ? Number(row.item_id) : null,
      targetUserId: row.target_user_id ? Number(row.target_user_id) : null,
      targetRole: row.target_role || '',
      createdBy: row.created_by || 'الإدارة',
      isActive: Boolean(row.is_active),
      isRead: Boolean(isRead),
      createdAtMs: Number(row.created_at_ms || 0),
      createdAt: row.created_at || ''
    };
  }

  function serializeAnnouncement(row, nowMs = Date.now()) {
    const lifecycleState = computeAnnouncementLifecycleState(row, nowMs);
    const imagePath = String(row.image_path || '').trim();
    const imageUrl = imagePath ? `/uploads/announcements/${encodeURIComponent(path.basename(imagePath))}` : '';
    return {
      id: Number(row.id),
      title: row.title || '',
      body: row.body || '',
      imagePath,
      imageUrl,
      internalLink: row.internal_link || '',
      ctaLabel: row.cta_label || 'عرض التفاصيل',
      priority: row.priority || 'normal',
      status: row.status || 'active',
      lifecycleState,
      startsAtMs: Number(row.starts_at_ms || 0),
      endsAtMs: Number(row.ends_at_ms || 0),
      durationMinutes: Number(row.duration_minutes || 0),
      displaySeconds: Number(row.display_seconds || 0),
      maxShowsPerUser: Number(row.max_shows_per_user || 1),
      cooldownMinutes: Number(row.cooldown_minutes || 0),
      viewsCount: Number(row.views_count || 0),
      clicksCount: Number(row.clicks_count || 0),
      dismissalsCount: Number(row.dismissals_count || 0),
      createdBy: row.created_by || 'الإدارة',
      stoppedBy: row.stopped_by || '',
      stoppedAtMs: Number(row.stopped_at_ms || 0),
      createdAtMs: Number(row.created_at_ms || 0),
      createdAt: row.created_at || ''
    };
  }

  function createNotification({
    type = 'admin',
    title,
    body = '',
    level = 'info',
    internalLink = '',
    imageUrl = '',
    sectionId = null,
    itemId = null,
    targetUserId = null,
    targetRole = '',
    createdBy = 'الإدارة'
  }) {
    const database = db();
    if (!database) return null;

    const cleanTitle = sanitizeText(title, 160);
    if (!cleanTitle) throw new Error('عنوان الإشعار مطلوب.');
    const cleanBody = sanitizeText(body, 600);
    const cleanType = VALID_TYPES.has(type) ? type : 'admin';
    const cleanLevel = VALID_LEVELS.has(level) ? level : 'info';
    const safeLink = validateInternalLink(internalLink);
    const safeImage = sanitizeLocalImageUrl(imageUrl);
    const safeTargetUid = targetUserId ? Number.parseInt(targetUserId, 10) : null;
    const safeTargetRole = String(targetRole || '').trim().toLowerCase().slice(0, 32);
    const now = Date.now();

    const ins = database.prepare(`
      INSERT INTO notifications (
        type, title, body, level, internal_link, image_url, section_id, item_id,
        target_user_id, target_role, created_by, is_active, created_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
    `).run(
      cleanType,
      cleanTitle,
      cleanBody,
      cleanLevel,
      safeLink,
      safeImage,
      sectionId ? Number(sectionId) : null,
      itemId ? Number(itemId) : null,
      Number.isInteger(safeTargetUid) && safeTargetUid > 0 ? safeTargetUid : null,
      safeTargetRole,
      sanitizeText(createdBy, 60) || 'الإدارة',
      now
    );

    const saved = database.prepare('SELECT * FROM notifications WHERE id = ?').get(ins.lastInsertRowid);
    const serialized = serializeNotification(saved, false);

    // Prune oldest rows beyond configured retention limit
    const cfg = getNotificationSettings();
    try {
      database.prepare(`
        DELETE FROM notifications
        WHERE id NOT IN (SELECT id FROM notifications ORDER BY id DESC LIMIT ?)
      `).run(cfg.retentionLimit);
    } catch (_e) { /* ignore */ }

    if (typeof broadcastEvent === 'function') {
      broadcastEvent('notification:new', { notification: serialized }, {
        targetUserId: serialized.targetUserId,
        targetRole: serialized.targetRole
      });
    }
    return serialized;
  }

  function notifyNewContentPublished({ title, sectionName = '', sectionId = null, itemId = null, itemType = 'item', createdBy = 'الإدارة', isAutoScan = false, count = 1 }) {
    const cfg = getNotificationSettings();
    if (!cfg.notificationsEnabled) return null;
    if (isAutoScan && !cfg.notifyOnAutoScan) return null;
    if (!isAutoScan && !cfg.notifyOnNewContent) return null;

    const cleanTitle = sanitizeText(title, 120);
    const notifTitle = isAutoScan && count > 1
      ? `تمت إضافة ${count} عناصر جديدة في ${sectionName || 'المكتبة'}`
      : `محتوى جديد: ${cleanTitle || 'عنصر جديد'}`;
    const notifBody = isAutoScan && count > 1
      ? `اكتشف الماسح التلقائي محتوى جديداً في قسم «${sectionName || 'المكتبة'}» وهو جاهز للتصفح الآن.`
      : `تم نشر «${cleanTitle}» في قسم «${sectionName || 'استراحة الكامل'}». اضغط للمشاهدة الآن.`;
    const link = itemId ? `#/item/${Number(itemId)}` : (sectionId ? `#/section/${Number(sectionId)}` : '#/');

    try {
      return createNotification({
        type: 'new_content',
        title: notifTitle,
        body: notifBody,
        level: 'success',
        internalLink: link,
        sectionId,
        itemId,
        createdBy: createdBy || 'المكتبة التلقائية'
      });
    } catch (err) {
      if (logger) logger.warn('تعذر إنشاء إشعار المحتوى الجديد', { error: err.message });
      return null;
    }
  }

  function listNotificationsForViewer({ viewerKey, authUser = null, limit = 50 }) {
    const database = db();
    if (!database) return { notifications: [], unreadCount: 0, preferences: getViewerPreferences(viewerKey) };

    const cfg = getNotificationSettings();
    const prefs = getViewerPreferences(viewerKey);
    if (!cfg.notificationsEnabled) {
      return { notifications: [], unreadCount: 0, preferences: prefs, globallyDisabled: true };
    }

    const safeLimit = Math.max(1, Math.min(150, Number.parseInt(limit, 10) || 50));
    const uid = authUser && authUser.id ? Number(authUser.id) : null;
    const role = authUser && authUser.role ? String(authUser.role).toLowerCase() : '';

    // Strictly isolate targeted notifications so user A never sees notifications targeted to user B
    const rows = database.prepare(`
      SELECT n.*, CASE WHEN r.notification_id IS NOT NULL THEN 1 ELSE 0 END AS is_read
      FROM notifications n
      LEFT JOIN notification_reads r
        ON r.notification_id = n.id AND r.viewer_key = ?
      WHERE n.is_active = 1
        AND (n.target_user_id IS NULL OR n.target_user_id = ?)
        AND (n.target_role = '' OR n.target_role = ?)
      ORDER BY n.id DESC
      LIMIT ?
    `).all(viewerKey, uid ?? -1, role || '__none__', safeLimit);

    const filtered = rows.filter((row) => {
      if (!prefs.enabled) return false;
      if (row.type === 'new_content' && !prefs.newContentEnabled) return false;
      if (row.type === 'admin' && !prefs.adminNoticesEnabled && row.level !== 'urgent') return false;
      return true;
    });

    const notifications = filtered.map((r) => serializeNotification(r, Boolean(r.is_read)));
    const unreadCount = notifications.filter((n) => !n.isRead).length;
    return { notifications, unreadCount, preferences: prefs };
  }

  function markNotificationRead(viewerKey, notificationId) {
    const database = db();
    const id = Number.parseInt(notificationId, 10);
    if (!database || !viewerKey || !Number.isInteger(id) || id <= 0) return false;
    database.prepare(`
      INSERT OR IGNORE INTO notification_reads (notification_id, viewer_key, read_at_ms)
      VALUES (?, ?, ?)
    `).run(id, viewerKey, Date.now());
    return true;
  }

  function markAllNotificationsRead(viewerKey, authUser = null) {
    const database = db();
    if (!database || !viewerKey) return 0;
    const uid = authUser && authUser.id ? Number(authUser.id) : -1;
    const role = authUser && authUser.role ? String(authUser.role).toLowerCase() : '__none__';
    const now = Date.now();
    const rows = database.prepare(`
      SELECT id FROM notifications
      WHERE is_active = 1
        AND (target_user_id IS NULL OR target_user_id = ?)
        AND (target_role = '' OR target_role = ?)
    `).all(uid, role);
    const ins = database.prepare('INSERT OR IGNORE INTO notification_reads (notification_id, viewer_key, read_at_ms) VALUES (?, ?, ?)');
    let count = 0;
    const tx = database.transaction(() => {
      for (const r of rows) {
        const res = ins.run(r.id, viewerKey, now);
        count += res.changes || 0;
      }
    });
    tx();
    return count;
  }

  function deleteNotification(notificationId, actorName = 'admin') {
    const database = db();
    const id = Number.parseInt(notificationId, 10);
    if (!database || !Number.isInteger(id) || id <= 0) return false;
    const res = database.prepare('DELETE FROM notifications WHERE id = ?').run(id);
    if (res.changes > 0) {
      logActivity(database, actorName, 'حذف إشعار', `تم حذف الإشعار #${id}`);
      return true;
    }
    return false;
  }

  // --------------------------------------------------------------------------
  // Popup Announcements: Scheduling, Duration, Image, Internal Link, Stop, History, Anti-Repeat
  // --------------------------------------------------------------------------
  function createAnnouncement(payload = {}, actorName = 'admin') {
    const database = db();
    if (!database) throw new AnnouncementValidationError('database', 'قاعدة البيانات غير جاهزة.');

    const cfg = getNotificationSettings();
    const title = sanitizeText(payload.title, 160);
    if (!title) throw new AnnouncementValidationError('title', 'حقل «عنوان الإعلان» مطلوب ولا يمكن تركه فارغاً.');
    const body = sanitizeText(payload.body, 1500);
    const ctaLabel = sanitizeText(payload.ctaLabel || 'عرض التفاصيل', 50) || 'عرض التفاصيل';
    const internalLink = validateInternalLink(payload.internalLink || '');
    const priority = VALID_PRIORITIES.has(payload.priority) ? payload.priority : 'normal';

    const now = Date.now();
    const rawStarts = (payload.startsAt !== undefined && payload.startsAt !== '' && payload.startsAt !== null)
      ? payload.startsAt
      : payload.startsAtMs;
    const startsAtMs = parseTimestampMs(rawStarts, 'startsAt', 'وقت ظهور الإعلان');
    const effectiveStart = startsAtMs > 0 ? startsAtMs : now;
    const durationMinutes = Math.max(0, Math.min(525600, parseIntField(payload.durationMinutes, 0)));
    const rawEnds = (payload.endsAt !== undefined && payload.endsAt !== '' && payload.endsAt !== null)
      ? payload.endsAt
      : payload.endsAtMs;
    let endsAtMs = parseTimestampMs(rawEnds, 'endsAt', 'وقت انتهاء الإعلان');
    if (endsAtMs === 0 && durationMinutes > 0) {
      endsAtMs = effectiveStart + durationMinutes * 60 * 1000;
    }
    if (endsAtMs > 0 && endsAtMs <= effectiveStart) {
      throw new AnnouncementValidationError('endsAt', 'وقت انتهاء الإعلان يجب أن يكون بعد وقت ظهوره.');
    }

    const displaySeconds = Math.max(0, Math.min(300, parseIntField(payload.displaySeconds, 0)));
    const maxShowsPerUser = Math.max(1, Math.min(20, parseIntField(payload.maxShowsPerUser, cfg.popupDefaultMaxShows)));
    const cooldownMinutes = Math.max(0, Math.min(43200, parseIntField(payload.cooldownMinutes, cfg.popupDefaultCooldownMinutes)));

    let imagePath = '';
    if (payload.imageDataUrl) {
      try {
        imagePath = saveAnnouncementImage(payload.imageDataUrl);
      } catch (imgErr) {
        throw new AnnouncementValidationError('imageDataUrl', imgErr.message);
      }
    }

    const ins = database.prepare(`
      INSERT INTO popup_announcements (
        title, body, image_path, internal_link, cta_label, priority, status,
        starts_at_ms, ends_at_ms, duration_minutes, display_seconds,
        max_shows_per_user, cooldown_minutes, created_by, created_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      title,
      body,
      imagePath,
      internalLink,
      ctaLabel,
      priority,
      startsAtMs,
      endsAtMs,
      durationMinutes,
      displaySeconds,
      maxShowsPerUser,
      cooldownMinutes,
      sanitizeText(actorName, 60) || 'الإدارة',
      now
    );

    const saved = database.prepare('SELECT * FROM popup_announcements WHERE id = ?').get(ins.lastInsertRowid);
    const serialized = serializeAnnouncement(saved, now);

    logActivity(database, actorName, 'إنشاء إعلان منبثق', title);

    if (serialized.lifecycleState === 'active' && cfg.popupsEnabled && typeof broadcastEvent === 'function') {
      broadcastEvent('announcement:active', { announcement: serialized });
    }
    return serialized;
  }

  function updateAnnouncement(idRaw, payload = {}, actorName = 'admin') {
    const database = db();
    const id = Number.parseInt(idRaw, 10);
    if (!database || !Number.isInteger(id) || id <= 0) throw new AnnouncementValidationError('id', 'معرّف الإعلان غير صالح.');
    const existing = database.prepare('SELECT * FROM popup_announcements WHERE id = ?').get(id);
    if (!existing) throw new AnnouncementValidationError('id', 'الإعلان غير موجود.');

    const title = payload.title !== undefined ? sanitizeText(payload.title, 160) : existing.title;
    if (!title) throw new AnnouncementValidationError('title', 'حقل «عنوان الإعلان» مطلوب ولا يمكن تركه فارغاً.');
    const body = payload.body !== undefined ? sanitizeText(payload.body, 1500) : existing.body;
    const ctaLabel = payload.ctaLabel !== undefined ? (sanitizeText(payload.ctaLabel, 50) || 'عرض التفاصيل') : existing.cta_label;
    const internalLink = payload.internalLink !== undefined ? validateInternalLink(payload.internalLink) : existing.internal_link;
    const priority = payload.priority !== undefined && VALID_PRIORITIES.has(payload.priority) ? payload.priority : existing.priority;

    const hasStartsInput = payload.startsAtMs !== undefined || payload.startsAt !== undefined;
    const hasEndsInput = payload.endsAtMs !== undefined || payload.endsAt !== undefined;
    const hasDurationInput = payload.durationMinutes !== undefined;
    const startsAtMs = hasStartsInput
      ? parseTimestampMs(
        (payload.startsAt !== undefined && payload.startsAt !== '' && payload.startsAt !== null) ? payload.startsAt : payload.startsAtMs,
        'startsAt',
        'وقت ظهور الإعلان'
      )
      : Number(existing.starts_at_ms || 0);
    const durationMinutes = hasDurationInput
      ? Math.max(0, Math.min(525600, parseIntField(payload.durationMinutes, 0)))
      : Number(existing.duration_minutes || 0);
    let endsAtMs = hasEndsInput
      ? parseTimestampMs(
        (payload.endsAt !== undefined && payload.endsAt !== '' && payload.endsAt !== null) ? payload.endsAt : payload.endsAtMs,
        'endsAt',
        'وقت انتهاء الإعلان'
      )
      : Number(existing.ends_at_ms || 0);
    if ((hasDurationInput || hasStartsInput) && !hasEndsInput) {
      const baseStart = startsAtMs > 0 ? startsAtMs : Date.now();
      endsAtMs = durationMinutes > 0 ? baseStart + durationMinutes * 60 * 1000 : 0;
    }
    const scheduleModified = hasStartsInput || hasEndsInput || hasDurationInput;
    const effectiveStart = startsAtMs > 0
      ? startsAtMs
      : (scheduleModified ? Date.now() : Number(existing.created_at_ms || 0));
    if (scheduleModified && endsAtMs > 0 && endsAtMs <= effectiveStart) {
      throw new AnnouncementValidationError('endsAt', 'وقت انتهاء الإعلان يجب أن يكون بعد وقت ظهوره.');
    }

    const displaySeconds = payload.displaySeconds !== undefined
      ? Math.max(0, Math.min(300, parseIntField(payload.displaySeconds, 0)))
      : Number(existing.display_seconds || 0);
    const maxShowsPerUser = payload.maxShowsPerUser !== undefined
      ? Math.max(1, Math.min(20, parseIntField(payload.maxShowsPerUser, 1)))
      : Number(existing.max_shows_per_user || 1);
    const cooldownMinutes = payload.cooldownMinutes !== undefined
      ? Math.max(0, Math.min(43200, parseIntField(payload.cooldownMinutes, 0)))
      : Number(existing.cooldown_minutes || 0);

    let imagePath = existing.image_path || '';
    if (payload.clearImage === true) {
      deleteAnnouncementImage(imagePath);
      imagePath = '';
    } else if (payload.imageDataUrl) {
      try {
        const nextImg = saveAnnouncementImage(payload.imageDataUrl);
        deleteAnnouncementImage(imagePath);
        imagePath = nextImg;
      } catch (imgErr) {
        throw new AnnouncementValidationError('imageDataUrl', imgErr.message);
      }
    }

    database.prepare(`
      UPDATE popup_announcements
      SET title = ?, body = ?, image_path = ?, internal_link = ?, cta_label = ?, priority = ?,
          starts_at_ms = ?, ends_at_ms = ?, duration_minutes = ?, display_seconds = ?,
          max_shows_per_user = ?, cooldown_minutes = ?
      WHERE id = ?
    `).run(
      title, body, imagePath, internalLink, ctaLabel, priority,
      startsAtMs, endsAtMs, durationMinutes, displaySeconds,
      maxShowsPerUser, cooldownMinutes, id
    );

    const updated = database.prepare('SELECT * FROM popup_announcements WHERE id = ?').get(id);
    logActivity(database, actorName, 'تعديل إعلان منبثق', title);
    return serializeAnnouncement(updated);
  }

  function stopAnnouncement(idRaw, actorName = 'admin') {
    const database = db();
    const id = Number.parseInt(idRaw, 10);
    if (!database || !Number.isInteger(id) || id <= 0) return null;
    const existing = database.prepare('SELECT * FROM popup_announcements WHERE id = ?').get(id);
    if (!existing) return null;
    const now = Date.now();
    database.prepare("UPDATE popup_announcements SET status = 'stopped', stopped_by = ?, stopped_at_ms = ? WHERE id = ?")
      .run(sanitizeText(actorName, 60) || 'الإدارة', now, id);
    logActivity(database, actorName, 'إيقاف إعلان منبثق', existing.title);
    if (typeof broadcastEvent === 'function') {
      broadcastEvent('announcement:stopped', { announcementId: id });
    }
    return serializeAnnouncement(database.prepare('SELECT * FROM popup_announcements WHERE id = ?').get(id), now);
  }

  function resumeAnnouncement(idRaw, actorName = 'admin') {
    const database = db();
    const id = Number.parseInt(idRaw, 10);
    if (!database || !Number.isInteger(id) || id <= 0) return null;
    const existing = database.prepare('SELECT * FROM popup_announcements WHERE id = ?').get(id);
    if (!existing) return null;
    const now = Date.now();
    // If previously expired and has a durationMinutes, extend cleanly from now
    let nextEnds = Number(existing.ends_at_ms || 0);
    if (nextEnds > 0 && nextEnds <= now && Number(existing.duration_minutes || 0) > 0) {
      nextEnds = now + Number(existing.duration_minutes) * 60 * 1000;
    }
    database.prepare("UPDATE popup_announcements SET status = 'active', stopped_by = '', stopped_at_ms = 0, ends_at_ms = ? WHERE id = ?")
      .run(nextEnds, id);
    const updated = serializeAnnouncement(database.prepare('SELECT * FROM popup_announcements WHERE id = ?').get(id), now);
    logActivity(database, actorName, 'إعادة تفعيل إعلان منبثق', existing.title);
    if (updated.lifecycleState === 'active' && getNotificationSettings().popupsEnabled && typeof broadcastEvent === 'function') {
      broadcastEvent('announcement:active', { announcement: updated });
    }
    return updated;
  }

  function deleteAnnouncement(idRaw, actorName = 'admin') {
    const database = db();
    const id = Number.parseInt(idRaw, 10);
    if (!database || !Number.isInteger(id) || id <= 0) return false;
    const existing = database.prepare('SELECT * FROM popup_announcements WHERE id = ?').get(id);
    if (!existing) return false;
    deleteAnnouncementImage(existing.image_path);
    database.prepare('DELETE FROM popup_announcements WHERE id = ?').run(id);
    logActivity(database, actorName, 'حذف إعلان منبثق', existing.title);
    if (typeof broadcastEvent === 'function') {
      broadcastEvent('announcement:stopped', { announcementId: id });
    }
    return true;
  }

  /**
   * Returns eligible active popup announcements for a specific viewer, strictly applying:
   * - Global popupsEnabled setting
   * - Viewer popupsEnabled preference (important announcements still show)
   * - Schedule window (starts_at_ms <= now < ends_at_ms)
   * - Anti-repeat enforcement (max_shows_per_user, cooldown_minutes, dismissed_at_ms)
   */
  function listActiveAnnouncementsForViewer(viewerKey, nowMs = Date.now()) {
    const database = db();
    if (!database) return [];
    const cfg = getNotificationSettings();
    if (!cfg.popupsEnabled) return [];

    const prefs = getViewerPreferences(viewerKey);
    const rows = database.prepare(`
      SELECT a.*,
             i.shown_count AS viewer_shown_count,
             i.last_shown_ms AS viewer_last_shown_ms,
             i.dismissed_at_ms AS viewer_dismissed_at_ms
      FROM popup_announcements a
      LEFT JOIN announcement_impressions i
        ON i.announcement_id = a.id AND i.viewer_key = ?
      WHERE a.status = 'active'
        AND (a.starts_at_ms = 0 OR a.starts_at_ms <= ?)
        AND (a.ends_at_ms = 0 OR a.ends_at_ms > ?)
      ORDER BY CASE WHEN a.priority = 'important' THEN 0 ELSE 1 END, a.id DESC
      LIMIT 10
    `).all(viewerKey, nowMs, nowMs);

    const eligible = [];
    for (const row of rows) {
      if (!prefs.popupsEnabled && row.priority !== 'important') continue;

      const shownCount = Number(row.viewer_shown_count || 0);
      const lastShownMs = Number(row.viewer_last_shown_ms || 0);
      const dismissedAtMs = Number(row.viewer_dismissed_at_ms || 0);
      const maxShows = Math.max(1, Number(row.max_shows_per_user || 1));
      const cooldownMs = Math.max(0, Number(row.cooldown_minutes || 0)) * 60 * 1000;

      // Anti-repeat rule 1: reached maximum allowed displays for this user
      if (shownCount >= maxShows) continue;
      // Anti-repeat rule 2: explicitly dismissed when single-show cap applies
      if (dismissedAtMs > 0 && maxShows <= 1) continue;
      // Anti-repeat rule 3: still within cooldown window since last display/dismissal
      const lastTouchMs = Math.max(lastShownMs, dismissedAtMs);
      if (lastTouchMs > 0 && cooldownMs > 0 && (nowMs - lastTouchMs) < cooldownMs) continue;

      eligible.push(serializeAnnouncement(row, nowMs));
    }
    return eligible;
  }

  function trackAnnouncementEvent(idRaw, viewerKey, eventType = 'impression', nowMs = Date.now()) {
    const database = db();
    const id = Number.parseInt(idRaw, 10);
    if (!database || !viewerKey || !Number.isInteger(id) || id <= 0) return { ok: false };
    const existing = database.prepare('SELECT id FROM popup_announcements WHERE id = ?').get(id);
    if (!existing) return { ok: false };

    const cleanEvent = String(eventType || 'impression').trim().toLowerCase();
    if (cleanEvent === 'impression') {
      database.prepare(`
        INSERT INTO announcement_impressions (announcement_id, viewer_key, shown_count, last_shown_ms)
        VALUES (?, ?, 1, ?)
        ON CONFLICT(announcement_id, viewer_key) DO UPDATE SET
          shown_count = shown_count + 1,
          last_shown_ms = excluded.last_shown_ms
      `).run(id, viewerKey, nowMs);
      database.prepare('UPDATE popup_announcements SET views_count = views_count + 1 WHERE id = ?').run(id);
    } else if (cleanEvent === 'dismiss') {
      database.prepare(`
        INSERT INTO announcement_impressions (announcement_id, viewer_key, shown_count, last_shown_ms, dismissed_at_ms)
        VALUES (?, ?, 1, ?, ?)
        ON CONFLICT(announcement_id, viewer_key) DO UPDATE SET
          dismissed_at_ms = excluded.dismissed_at_ms,
          last_shown_ms = CASE WHEN last_shown_ms = 0 THEN excluded.last_shown_ms ELSE last_shown_ms END
      `).run(id, viewerKey, nowMs, nowMs);
      database.prepare('UPDATE popup_announcements SET dismissals_count = dismissals_count + 1 WHERE id = ?').run(id);
    } else if (cleanEvent === 'click') {
      database.prepare(`
        INSERT INTO announcement_impressions (announcement_id, viewer_key, shown_count, last_shown_ms, clicked_at_ms)
        VALUES (?, ?, 1, ?, ?)
        ON CONFLICT(announcement_id, viewer_key) DO UPDATE SET
          clicked_at_ms = excluded.clicked_at_ms
      `).run(id, viewerKey, nowMs, nowMs);
      database.prepare('UPDATE popup_announcements SET clicks_count = clicks_count + 1 WHERE id = ?').run(id);
    } else {
      return { ok: false };
    }
    return { ok: true };
  }

  function listAllAnnouncements(nowMs = Date.now()) {
    const database = db();
    if (!database) return [];
    const rows = database.prepare('SELECT * FROM popup_announcements ORDER BY id DESC LIMIT 150').all();
    return rows.map((r) => serializeAnnouncement(r, nowMs));
  }

  function listAllNotificationsAdmin(limit = 100) {
    const database = db();
    if (!database) return [];
    const safeLimit = Math.max(1, Math.min(300, Number.parseInt(limit, 10) || 100));
    const rows = database.prepare('SELECT * FROM notifications ORDER BY id DESC LIMIT ?').all(safeLimit);
    return rows.map((r) => serializeNotification(r, false));
  }

  function serializePromoBanner(row) {
    const imagePath = String(row.image_path || '').trim();
    const imageUrl = imagePath ? `/uploads/banners/${encodeURIComponent(path.basename(imagePath))}` : '';
    return {
      id: Number(row.id),
      title: row.title || '',
      subtitle: row.subtitle || '',
      imagePath,
      imageUrl,
      targetUrl: row.target_url || '',
      sortOrder: Number(row.sort_order || 0),
      isActive: Boolean(row.is_active),
      createdBy: row.created_by || 'الإدارة',
      createdAt: row.created_at || ''
    };
  }

  function listPromoBanners({ activeOnly = false } = {}) {
    const database = db();
    if (!database) return [];
    const sql = activeOnly
      ? 'SELECT * FROM promo_banner_slides WHERE is_active = 1 ORDER BY sort_order ASC, id ASC LIMIT 60'
      : 'SELECT * FROM promo_banner_slides ORDER BY sort_order ASC, id ASC LIMIT 60';
    return database.prepare(sql).all().map(serializePromoBanner);
  }

  function createPromoBanner(payload = {}, actorName = 'الإدارة') {
    const database = db();
    if (!database) throw new Error('قاعدة البيانات غير متاحة.');
    if (!payload.imageDataUrl || !String(payload.imageDataUrl).trim()) {
      throw new AnnouncementValidationError('imageDataUrl', 'يرجى اختيار صورة للبنر الإعلاني أولاً.');
    }
    const title = sanitizeText(payload.title || '', 160);
    const subtitle = sanitizeText(payload.subtitle || '', 240);
    const targetUrl = sanitizeAppPromoUrl(payload.targetUrl || '');
    const isActive = payload.isActive === false ? 0 : 1;
    const maxRow = database.prepare('SELECT COALESCE(MAX(sort_order), 0) AS max_order FROM promo_banner_slides').get();
    const sortOrder = payload.sortOrder !== undefined && payload.sortOrder !== ''
      ? Math.max(0, parseIntField(payload.sortOrder, 0))
      : Number(maxRow?.max_order || 0) + 1;

    const imagePath = savePromoBannerImage(payload.imageDataUrl);
    const ins = database.prepare(`
      INSERT INTO promo_banner_slides (
        title, subtitle, image_path, target_url, sort_order, is_active, created_by
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(title, subtitle, imagePath, targetUrl, sortOrder, isActive, sanitizeText(actorName, 80) || 'الإدارة');
    const saved = database.prepare('SELECT * FROM promo_banner_slides WHERE id = ?').get(ins.lastInsertRowid);
    try {
      logActivity(database, actorName, 'إضافة صورة بنر إعلاني', title || imagePath);
    } catch (_e) { /* ignore */ }
    return serializePromoBanner(saved);
  }

  function createPromoBannersBatch(slides = [], actorName = 'الإدارة') {
    const list = Array.isArray(slides) ? slides : [];
    if (!list.length) {
      throw new AnnouncementValidationError('slides', 'يرجى اختيار صورة واحدة على الأقل لرفعها.');
    }
    if (list.length > 15) {
      throw new AnnouncementValidationError('slides', 'يمكن رفع 15 صورة كحد أقصى في الدفعة الواحدة.');
    }
    // Pre-validate all entries before writing any file to disk
    for (let i = 0; i < list.length; i += 1) {
      const entry = list[i] || {};
      validatePromoBannerImageDataUrl(entry.imageDataUrl);
      sanitizeAppPromoUrl(entry.targetUrl || '');
    }
    const created = [];
    for (const entry of list) {
      created.push(createPromoBanner(entry, actorName));
    }
    return created;
  }

  function updatePromoBanner(slideId, payload = {}, actorName = 'الإدارة') {
    const database = db();
    if (!database) throw new Error('قاعدة البيانات غير متاحة.');
    const id = Number.parseInt(slideId, 10);
    if (!Number.isInteger(id) || id <= 0) {
      throw new AnnouncementValidationError('id', 'معرّف صورة البنر غير صالح.');
    }
    const existing = database.prepare('SELECT * FROM promo_banner_slides WHERE id = ?').get(id);
    if (!existing) {
      throw new AnnouncementValidationError('id', 'صورة البنر غير موجودة.');
    }
    const title = payload.title !== undefined ? sanitizeText(payload.title, 160) : existing.title;
    const subtitle = payload.subtitle !== undefined ? sanitizeText(payload.subtitle, 240) : existing.subtitle;
    const targetUrl = payload.targetUrl !== undefined ? sanitizeAppPromoUrl(payload.targetUrl) : existing.target_url;
    const isActive = payload.isActive !== undefined ? (payload.isActive ? 1 : 0) : Number(existing.is_active);
    const sortOrder = payload.sortOrder !== undefined
      ? Math.max(0, parseIntField(payload.sortOrder, Number(existing.sort_order || 0)))
      : Number(existing.sort_order || 0);

    let imagePath = existing.image_path;
    if (payload.imageDataUrl && String(payload.imageDataUrl).trim()) {
      const nextImg = savePromoBannerImage(payload.imageDataUrl);
      if (existing.image_path) deletePromoBannerImage(existing.image_path);
      imagePath = nextImg;
    }

    database.prepare(`
      UPDATE promo_banner_slides
      SET title = ?, subtitle = ?, image_path = ?, target_url = ?, sort_order = ?, is_active = ?
      WHERE id = ?
    `).run(title, subtitle, imagePath, targetUrl, sortOrder, isActive, id);

    const updated = database.prepare('SELECT * FROM promo_banner_slides WHERE id = ?').get(id);
    try {
      logActivity(database, actorName, 'تحديث صورة بنر إعلاني', title || `#${id}`);
    } catch (_e) { /* ignore */ }
    return serializePromoBanner(updated);
  }

  function reorderPromoBanners(orderedIds = [], actorName = 'الإدارة') {
    const database = db();
    if (!database) return [];
    const ids = Array.isArray(orderedIds)
      ? orderedIds.map((v) => Number.parseInt(v, 10)).filter((n) => Number.isInteger(n) && n > 0)
      : [];
    if (!ids.length) {
      throw new AnnouncementValidationError('orderedIds', 'قائمة ترتيب صور البنر فارغة أو غير صالحة.');
    }
    const stmt = database.prepare('UPDATE promo_banner_slides SET sort_order = ? WHERE id = ?');
    ids.forEach((id, idx) => {
      stmt.run(idx + 1, id);
    });
    try {
      logActivity(database, actorName, 'إعادة ترتيب صور البنر الإعلاني', `تم ترتيب ${ids.length} صورة`);
    } catch (_e) { /* ignore */ }
    return listPromoBanners();
  }

  function deletePromoBanner(slideId, actorName = 'الإدارة') {
    const database = db();
    if (!database) return false;
    const id = Number.parseInt(slideId, 10);
    if (!Number.isInteger(id) || id <= 0) return false;
    const existing = database.prepare('SELECT * FROM promo_banner_slides WHERE id = ?').get(id);
    if (!existing) return false;
    if (existing.image_path) deletePromoBannerImage(existing.image_path);
    database.prepare('DELETE FROM promo_banner_slides WHERE id = ?').run(id);
    try {
      logActivity(database, actorName, 'حذف صورة بنر إعلاني', existing.title || existing.image_path || `#${id}`);
    } catch (_e) { /* ignore */ }
    return true;
  }

  return {
    validateInternalLink,
    getNotificationSettings,
    updateNotificationSettings,
    getViewerPreferences,
    saveViewerPreferences,
    createNotification,
    notifyNewContentPublished,
    listNotificationsForViewer,
    markNotificationRead,
    markAllNotificationsRead,
    deleteNotification,
    createAnnouncement,
    updateAnnouncement,
    stopAnnouncement,
    resumeAnnouncement,
    deleteAnnouncement,
    listActiveAnnouncementsForViewer,
    trackAnnouncementEvent,
    listAllAnnouncements,
    listAllNotificationsAdmin,
    listPromoBanners,
    createPromoBanner,
    createPromoBannersBatch,
    updatePromoBanner,
    reorderPromoBanners,
    deletePromoBanner
  };
}

module.exports = {
  AnnouncementValidationError,
  DEFAULT_PROMO_BANNER_LINES,
  sanitizeAppPromoUrl,
  validateInternalLink,
  computeAnnouncementLifecycleState,
  createNotificationsService
};
