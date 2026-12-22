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

function sanitizeText(raw, maxLen = 400) {
  return String(raw || '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .trim()
    .slice(0, maxLen);
}

/**
 * Strictly validates internal magazine links only (blocks javascript:, data:, external redirects, path traversal).
 * Examples of valid internal links:
 *   "#/", "#/section/5", "#/item/42", "#/featured", "#/exclusive", "#/favorites", "#/most_viewed", "/status"
 */
function validateInternalLink(raw) {
  const clean = String(raw || '').trim();
  if (!clean) return '';
  if (clean.length > 300) throw new Error('الرابط الداخلي طويل جداً.');
  if (/[\u0000-\u001F\u007F\s]/.test(clean)) {
    throw new Error('الرابط الداخلي يحتوي على رموز أو مسافات غير صالحة.');
  }
  if (clean.includes('..') || clean.startsWith('//')) {
    throw new Error('الرابط الداخلي غير مسموح به.');
  }
  const lower = clean.toLowerCase();
  if (
    lower.startsWith('javascript:') ||
    lower.startsWith('data:') ||
    lower.startsWith('vbscript:') ||
    lower.startsWith('http://') ||
    lower.startsWith('https://')
  ) {
    throw new Error('يُسمح فقط بالروابط الداخلية للمجلة (مثل #/section/1 أو #/item/5 أو #/featured).');
  }
  if (clean.startsWith('#/')) {
    if (!/^#\/[a-zA-Z0-9_\-/?=&.%]*$/.test(clean)) {
      throw new Error('صيغة الرابط الداخلي غير صالحة.');
    }
    return clean;
  }
  if (clean.startsWith('/')) {
    if (!/^\/[a-zA-Z0-9_\-/?=&.%#]*$/.test(clean)) {
      throw new Error('صيغة المسار الداخلي غير صالحة.');
    }
    return clean;
  }
  throw new Error('يجب أن يبدأ الرابط الداخلي بـ #/ أو / (مثل #/section/1 أو #/featured).');
}

function sanitizeLocalImageUrl(raw) {
  const clean = String(raw || '').trim();
  if (!clean) return '';
  if (
    /^\/(uploads\/(announcements|posters|avatars)\/[a-zA-Z0-9._%-]+|api\/(item-poster|section-poster|image)\/\d+(\?[^\s"<>]*)?)$/.test(clean) &&
    !clean.includes('..')
  ) {
    return clean;
  }
  return '';
}

function parseTimestampMs(raw) {
  if (raw === null || raw === undefined || raw === '') return 0;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw > 0 ? Math.floor(raw) : 0;
  }
  const str = String(raw).trim();
  if (/^\d{10,16}$/.test(str)) {
    const n = Number.parseInt(str, 10);
    return Number.isFinite(n) && n > 0 ? n : 0;
  }
  const parsed = Date.parse(str);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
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

function createNotificationsService({ getDb, announcementsDir, broadcastEvent, logger }) {
  function db() {
    return getDb();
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
    const baseDir = path.resolve(announcementsDir);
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
    const baseDir = path.resolve(announcementsDir);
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
        retentionLimit: 200
      };
    }
    return {
      notificationsEnabled: getSetting(database, 'notifications_enabled', '1') !== '0',
      notifyOnNewContent: getSetting(database, 'notify_on_new_content', '1') !== '0',
      notifyOnAutoScan: getSetting(database, 'notify_on_auto_scan', '1') !== '0',
      popupsEnabled: getSetting(database, 'popups_enabled', '1') !== '0',
      popupDefaultCooldownMinutes: Math.max(0, Math.min(43200, Number.parseInt(getSetting(database, 'popup_default_cooldown_minutes', '1440'), 10) || 1440)),
      popupDefaultMaxShows: Math.max(1, Math.min(20, Number.parseInt(getSetting(database, 'popup_default_max_shows', '1'), 10) || 1)),
      retentionLimit: Math.max(20, Math.min(1000, Number.parseInt(getSetting(database, 'notifications_retention_limit', '200'), 10) || 200))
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
      const v = Math.max(0, Math.min(43200, Number.parseInt(updates.popupDefaultCooldownMinutes, 10) || 0));
      setSetting(database, 'popup_default_cooldown_minutes', String(v));
    }
    if (updates.popupDefaultMaxShows !== undefined) {
      const v = Math.max(1, Math.min(20, Number.parseInt(updates.popupDefaultMaxShows, 10) || 1));
      setSetting(database, 'popup_default_max_shows', String(v));
    }
    if (updates.retentionLimit !== undefined) {
      const v = Math.max(20, Math.min(1000, Number.parseInt(updates.retentionLimit, 10) || 200));
      setSetting(database, 'notifications_retention_limit', String(v));
    }
    try {
      logActivity(database, actorName, 'تحديث إعدادات الإشعارات', 'تم حفظ إعدادات الإشعارات والإعلانات المنبثقة');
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
    if (!database) throw new Error('قاعدة البيانات غير جاهزة.');

    const cfg = getNotificationSettings();
    const title = sanitizeText(payload.title, 160);
    if (!title) throw new Error('عنوان الإعلان مطلوب.');
    const body = sanitizeText(payload.body, 1500);
    const ctaLabel = sanitizeText(payload.ctaLabel || 'عرض التفاصيل', 50) || 'عرض التفاصيل';
    const internalLink = validateInternalLink(payload.internalLink || '');
    const priority = VALID_PRIORITIES.has(payload.priority) ? payload.priority : 'normal';

    const now = Date.now();
    const startsAtMs = parseTimestampMs(payload.startsAtMs ?? payload.startsAt);
    const effectiveStart = startsAtMs > 0 ? startsAtMs : now;
    const durationMinutes = Math.max(0, Math.min(525600, Number.parseInt(payload.durationMinutes, 10) || 0));
    let endsAtMs = parseTimestampMs(payload.endsAtMs ?? payload.endsAt);
    if (endsAtMs === 0 && durationMinutes > 0) {
      endsAtMs = effectiveStart + durationMinutes * 60 * 1000;
    }
    if (endsAtMs > 0 && endsAtMs <= effectiveStart) {
      throw new Error('وقت انتهاء الإعلان يجب أن يكون بعد وقت ظهوره.');
    }

    const displaySeconds = Math.max(0, Math.min(300, Number.parseInt(payload.displaySeconds, 10) || 0));
    const maxShowsPerUser = Math.max(1, Math.min(20, Number.parseInt(payload.maxShowsPerUser ?? cfg.popupDefaultMaxShows, 10) || 1));
    const cooldownMinutes = Math.max(0, Math.min(43200, Number.parseInt(payload.cooldownMinutes ?? cfg.popupDefaultCooldownMinutes, 10) || 0));

    let imagePath = '';
    if (payload.imageDataUrl) {
      imagePath = saveAnnouncementImage(payload.imageDataUrl);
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
    if (!database || !Number.isInteger(id) || id <= 0) throw new Error('معرّف الإعلان غير صالح.');
    const existing = database.prepare('SELECT * FROM popup_announcements WHERE id = ?').get(id);
    if (!existing) throw new Error('الإعلان غير موجود.');

    const title = payload.title !== undefined ? sanitizeText(payload.title, 160) : existing.title;
    if (!title) throw new Error('عنوان الإعلان مطلوب.');
    const body = payload.body !== undefined ? sanitizeText(payload.body, 1500) : existing.body;
    const ctaLabel = payload.ctaLabel !== undefined ? (sanitizeText(payload.ctaLabel, 50) || 'عرض التفاصيل') : existing.cta_label;
    const internalLink = payload.internalLink !== undefined ? validateInternalLink(payload.internalLink) : existing.internal_link;
    const priority = payload.priority !== undefined && VALID_PRIORITIES.has(payload.priority) ? payload.priority : existing.priority;

    const startsAtMs = payload.startsAtMs !== undefined || payload.startsAt !== undefined
      ? parseTimestampMs(payload.startsAtMs ?? payload.startsAt)
      : Number(existing.starts_at_ms || 0);
    const durationMinutes = payload.durationMinutes !== undefined
      ? Math.max(0, Math.min(525600, Number.parseInt(payload.durationMinutes, 10) || 0))
      : Number(existing.duration_minutes || 0);
    let endsAtMs = payload.endsAtMs !== undefined || payload.endsAt !== undefined
      ? parseTimestampMs(payload.endsAtMs ?? payload.endsAt)
      : Number(existing.ends_at_ms || 0);
    if (payload.durationMinutes !== undefined && payload.endsAtMs === undefined && payload.endsAt === undefined) {
      const baseStart = startsAtMs > 0 ? startsAtMs : Date.now();
      endsAtMs = durationMinutes > 0 ? baseStart + durationMinutes * 60 * 1000 : 0;
    }

    const displaySeconds = payload.displaySeconds !== undefined
      ? Math.max(0, Math.min(300, Number.parseInt(payload.displaySeconds, 10) || 0))
      : Number(existing.display_seconds || 0);
    const maxShowsPerUser = payload.maxShowsPerUser !== undefined
      ? Math.max(1, Math.min(20, Number.parseInt(payload.maxShowsPerUser, 10) || 1))
      : Number(existing.max_shows_per_user || 1);
    const cooldownMinutes = payload.cooldownMinutes !== undefined
      ? Math.max(0, Math.min(43200, Number.parseInt(payload.cooldownMinutes, 10) || 0))
      : Number(existing.cooldown_minutes || 0);

    let imagePath = existing.image_path || '';
    if (payload.clearImage === true) {
      deleteAnnouncementImage(imagePath);
      imagePath = '';
    } else if (payload.imageDataUrl) {
      const nextImg = saveAnnouncementImage(payload.imageDataUrl);
      deleteAnnouncementImage(imagePath);
      imagePath = nextImg;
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
    listAllNotificationsAdmin
  };
}

module.exports = {
  validateInternalLink,
  computeAnnouncementLifecycleState,
  createNotificationsService
};
