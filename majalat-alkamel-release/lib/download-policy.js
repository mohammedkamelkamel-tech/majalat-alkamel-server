'use strict';

// ============================================================================
// Unified Download Policy & Scheduled Download Pause Engine
// Controls global downloads, per-section inheritance, and scheduled pause
// windows across all endpoints and all 3 frontend themes.
// ============================================================================

const DOWNLOAD_SCHEDULE_SETTING_KEYS = [
  'download_pause_schedule_enabled',
  'download_pause_schedule_days',
  'download_pause_schedule_start',
  'download_pause_schedule_end',
  'download_pause_schedule_timezone'
];

// Display order for Arabic UI: Saturday (6) -> Friday (5)
const ARABIC_WEEKDAYS = [
  { id: 6, key: 'sat', label: 'السبت', shortLabel: 'السبت' },
  { id: 0, key: 'sun', label: 'الأحد', shortLabel: 'الأحد' },
  { id: 1, key: 'mon', label: 'الاثنين', shortLabel: 'الاثنين' },
  { id: 2, key: 'tue', label: 'الثلاثاء', shortLabel: 'الثلاثاء' },
  { id: 3, key: 'wed', label: 'الأربعاء', shortLabel: 'الأربعاء' },
  { id: 4, key: 'thu', label: 'الخميس', shortLabel: 'الخميس' },
  { id: 5, key: 'fri', label: 'الجمعة', shortLabel: 'الجمعة' }
];

const WEEKDAY_LABEL_BY_ID = new Map(ARABIC_WEEKDAYS.map((d) => [d.id, d.label]));
const DEFAULT_SCHEDULE_DAYS = [0, 1, 2, 3, 4, 5, 6];
const DEFAULT_SCHEDULE_START = '20:00';
const DEFAULT_SCHEDULE_END = '23:59';

const EN_WEEKDAY_TO_INDEX = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6
};

function pad2(n) {
  return String(Math.max(0, Math.floor(Number(n) || 0))).padStart(2, '0');
}

function normalizeScheduleTime(raw, fallback = DEFAULT_SCHEDULE_START) {
  const s = String(raw ?? '').trim();
  const match = s.match(/^(\d{1,2}):(\d{2})(?::\d{2})?$/);
  if (!match) return fallback;
  const h = Number.parseInt(match[1], 10);
  const m = Number.parseInt(match[2], 10);
  if (!Number.isFinite(h) || !Number.isFinite(m) || h < 0 || h > 23 || m < 0 || m > 59) {
    return fallback;
  }
  return `${pad2(h)}:${pad2(m)}`;
}

function parseTimeToMinutes(hhmm) {
  const clean = normalizeScheduleTime(hhmm, '00:00');
  const [h, m] = clean.split(':').map((x) => Number.parseInt(x, 10));
  return h * 60 + m;
}

function parseScheduleDays(raw) {
  let items = [];
  if (Array.isArray(raw)) {
    items = raw;
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) items = parsed;
      } catch (_e) {
        items = trimmed.split(/[\s,;،]+/);
      }
    } else {
      items = trimmed.split(/[\s,;،]+/);
    }
  } else if (typeof raw === 'number') {
    items = [raw];
  } else {
    return [...DEFAULT_SCHEDULE_DAYS];
  }

  const set = new Set();
  for (const token of items) {
    const num = Number.parseInt(String(token).trim(), 10);
    if (Number.isInteger(num) && num >= 0 && num <= 6) {
      set.add(num);
    }
  }
  return Array.from(set).sort((a, b) => a - b);
}

function serializeScheduleDays(raw) {
  return parseScheduleDays(raw).join(',');
}

function sanitizeTimezone(raw) {
  const s = String(raw ?? '').trim();
  if (!s || s.toLowerCase() === 'local' || s.toLowerCase() === 'server') {
    return 'local';
  }
  try {
    Intl.DateTimeFormat('en-US', { timeZone: s }).format(new Date());
    return s;
  } catch (_e) {
    return 'local';
  }
}

function getLocalClockParts(now = new Date(), timezone = 'local') {
  const dateObj = now instanceof Date ? now : new Date(now);
  const tz = sanitizeTimezone(timezone);
  if (tz !== 'local') {
    try {
      const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: tz,
        weekday: 'short',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false
      }).formatToParts(dateObj);
      const map = {};
      for (const p of parts) {
        map[p.type] = p.value;
      }
      const dow = EN_WEEKDAY_TO_INDEX[map.weekday];
      let hours = Number.parseInt(map.hour, 10);
      const minutes = Number.parseInt(map.minute, 10);
      if (hours === 24) hours = 0;
      if (Number.isInteger(dow) && Number.isFinite(hours) && Number.isFinite(minutes)) {
        return {
          dayOfWeek: dow,
          hours,
          minutes,
          timeLabel: `${pad2(hours)}:${pad2(minutes)}`,
          timezone: tz
        };
      }
    } catch (_e) {
      // Fallback to local OS timezone below
    }
  }

  let resolvedTz = 'local';
  try {
    resolvedTz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'local';
  } catch (_e) { /* ignore */ }
  const hours = dateObj.getHours();
  const minutes = dateObj.getMinutes();
  return {
    dayOfWeek: dateObj.getDay(),
    hours,
    minutes,
    timeLabel: `${pad2(hours)}:${pad2(minutes)}`,
    timezone: resolvedTz
  };
}

function readSettingRaw(db, key, fallback) {
  if (!db) return fallback;
  try {
    const row = db.prepare('SELECT value FROM app_settings WHERE key = ?').get(key);
    return row && row.value !== undefined && row.value !== null ? String(row.value) : fallback;
  } catch (_e) {
    return fallback;
  }
}

function getDownloadScheduleConfig(db) {
  const enabled = readSettingRaw(db, 'download_pause_schedule_enabled', '0') === '1';
  const rawDays = readSettingRaw(db, 'download_pause_schedule_days', DEFAULT_SCHEDULE_DAYS.join(','));
  const days = parseScheduleDays(rawDays);
  const startTime = normalizeScheduleTime(
    readSettingRaw(db, 'download_pause_schedule_start', DEFAULT_SCHEDULE_START),
    DEFAULT_SCHEDULE_START
  );
  const endTime = normalizeScheduleTime(
    readSettingRaw(db, 'download_pause_schedule_end', DEFAULT_SCHEDULE_END),
    DEFAULT_SCHEDULE_END
  );
  const timezone = sanitizeTimezone(readSettingRaw(db, 'download_pause_schedule_timezone', 'local'));
  return {
    enabled,
    days,
    startTime,
    endTime,
    timezone
  };
}

function evaluateDownloadSchedule(config, now = new Date()) {
  const enabled = Boolean(config && config.enabled);
  const days = parseScheduleDays(config && config.days !== undefined ? config.days : DEFAULT_SCHEDULE_DAYS);
  const startTime = normalizeScheduleTime(config && config.startTime, DEFAULT_SCHEDULE_START);
  const endTime = normalizeScheduleTime(config && config.endTime, DEFAULT_SCHEDULE_END);
  const configuredTz = sanitizeTimezone(config && config.timezone);
  const clock = getLocalClockParts(now, configuredTz);

  const daySet = new Set(days);
  const today = clock.dayOfWeek;
  const yesterday = (today + 6) % 7;
  const nowMins = clock.hours * 60 + clock.minutes;
  const startMins = parseTimeToMinutes(startTime);
  const endMins = parseTimeToMinutes(endTime);

  let isPausedNow = false;
  if (enabled && daySet.size > 0) {
    if (startMins < endMins) {
      // Standard same-day window, e.g. 18:00 -> 23:30
      isPausedNow = daySet.has(today) && nowMins >= startMins && nowMins < endMins;
    } else if (startMins > endMins) {
      // Overnight window, e.g. 22:00 -> 02:00
      const inLatePart = daySet.has(today) && nowMins >= startMins;
      const inEarlyPart = daySet.has(yesterday) && nowMins < endMins;
      isPausedNow = inLatePart || inEarlyPart;
    } else {
      // Equal start & end means full 24h on selected days
      isPausedNow = daySet.has(today);
    }
  }

  const orderedSelectedDays = ARABIC_WEEKDAYS.filter((d) => daySet.has(d.id));
  const pausedUntil = isPausedNow ? endTime : null;
  const statusLabelAr = isPausedNow
    ? `متوقف بالجدولة حتى الساعة ${endTime}`
    : (enabled && daySet.size > 0
      ? `مفعّل حالياً (الجدولة مبرمجة ${startTime} – ${endTime})`
      : 'مفعّل حالياً');
  const viewerBadgeAr = isPausedNow
    ? `التحميل متوقف مؤقتاً للمشاهدة فقط حتى الساعة ${endTime}`
    : '';

  return {
    enabled,
    isPausedNow,
    days,
    dayLabelsAr: orderedSelectedDays.map((d) => d.label),
    startTime,
    endTime,
    timezone: configuredTz,
    effectiveTimezone: clock.timezone,
    serverTimeNow: clock.timeLabel,
    serverDayOfWeek: today,
    serverDayLabelAr: WEEKDAY_LABEL_BY_ID.get(today) || '',
    pausedUntil,
    statusCode: isPausedNow ? 'paused_by_schedule' : 'active',
    statusLabelAr,
    viewerBadgeAr
  };
}

/**
 * Checks whether a section (or any ancestor section) has allow_downloads disabled.
 * Sub-sections and newly created sections automatically inherit their parent section's policy
 * unless explicitly enabled/disabled at their own level — if ANY ancestor disables downloads,
 * child sections inherit the restriction automatically.
 */
function resolveSectionDownloadAllowance(db, sectionRow) {
  if (!sectionRow) {
    return { allowed: true, source: 'inherited' };
  }
  if (sectionRow.allow_downloads === 0 || sectionRow.allow_downloads === false) {
    return { allowed: false, source: 'section', blockedSectionName: sectionRow.name || '' };
  }
  if (!db) {
    return { allowed: true, source: 'section' };
  }
  const visited = new Set([Number(sectionRow.id)]);
  let parentId = sectionRow.parent_id ? Number(sectionRow.parent_id) : null;
  while (parentId && !visited.has(parentId) && visited.size < 25) {
    visited.add(parentId);
    const parentSec = db
      .prepare('SELECT id, parent_id, name, allow_downloads FROM sections WHERE id = ?')
      .get(parentId);
    if (!parentSec) break;
    if (parentSec.allow_downloads === 0 || parentSec.allow_downloads === false) {
      return { allowed: false, source: 'parent_section', blockedSectionName: parentSec.name || '' };
    }
    parentId = parentSec.parent_id ? Number(parentSec.parent_id) : null;
  }
  return { allowed: true, source: 'inherited' };
}

/**
 * Single authoritative download policy resolver for ALL sections, items, API routes, and themes.
 */
function resolveEffectiveDownloadPolicy(db, sectionRow = null, now = new Date()) {
  const globalAllowDownloads = readSettingRaw(db, 'global_allow_downloads', '1') !== '0';
  const scheduleCfg = getDownloadScheduleConfig(db);
  const schedule = evaluateDownloadSchedule(scheduleCfg, now);

  if (!globalAllowDownloads) {
    return {
      allowed: false,
      globalAllowDownloads: false,
      sectionAllowDownloads: resolveSectionDownloadAllowance(db, sectionRow).allowed,
      isPausedBySchedule: false,
      code: 'DOWNLOADS_DISABLED_GLOBAL',
      httpStatus: 403,
      reason: 'التحميل المباشر متوقف حالياً للمشاهدة فقط من إعدادات الإدارة.',
      badgeText: 'التحميل متوقف مؤقتاً للمشاهدة فقط',
      pausedUntil: null,
      statusLabelAr: 'متوقف عاماً على مستوى المنصة (للمشاهدة فقط)',
      schedule
    };
  }

  if (schedule.isPausedNow) {
    return {
      allowed: false,
      globalAllowDownloads: true,
      sectionAllowDownloads: resolveSectionDownloadAllowance(db, sectionRow).allowed,
      isPausedBySchedule: true,
      code: 'DOWNLOADS_PAUSED_BY_SCHEDULE',
      httpStatus: 423,
      reason: `التحميل متوقف مؤقتاً حسب الجدولة للمشاهدة فقط حتى الساعة ${schedule.endTime}.`,
      badgeText: `التحميل متوقف مؤقتاً للمشاهدة فقط حتى ${schedule.endTime}`,
      pausedUntil: schedule.endTime,
      statusLabelAr: `متوقف بالجدولة حتى الساعة ${schedule.endTime}`,
      schedule
    };
  }

  const secCheck = resolveSectionDownloadAllowance(db, sectionRow);
  if (!secCheck.allowed) {
    return {
      allowed: false,
      globalAllowDownloads: true,
      sectionAllowDownloads: false,
      isPausedBySchedule: false,
      code: 'DOWNLOADS_DISABLED_SECTION',
      httpStatus: 403,
      reason: 'التحميل المباشر معطّل لهذا القسم حالياً (للمشاهدة فقط).',
      badgeText: 'التحميل متوقف لهذا القسم (للمشاهدة فقط)',
      pausedUntil: null,
      statusLabelAr: 'معطّل لهذا القسم',
      schedule
    };
  }

  return {
    allowed: true,
    globalAllowDownloads: true,
    sectionAllowDownloads: true,
    isPausedBySchedule: false,
    code: '',
    httpStatus: 200,
    reason: '',
    badgeText: '',
    pausedUntil: null,
    statusLabelAr: schedule.statusLabelAr,
    schedule
  };
}

module.exports = {
  DOWNLOAD_SCHEDULE_SETTING_KEYS,
  ARABIC_WEEKDAYS,
  DEFAULT_SCHEDULE_DAYS,
  DEFAULT_SCHEDULE_START,
  DEFAULT_SCHEDULE_END,
  normalizeScheduleTime,
  parseTimeToMinutes,
  parseScheduleDays,
  serializeScheduleDays,
  sanitizeTimezone,
  getDownloadScheduleConfig,
  evaluateDownloadSchedule,
  resolveSectionDownloadAllowance,
  resolveEffectiveDownloadPolicy
};
