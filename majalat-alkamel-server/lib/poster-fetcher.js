'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const dns = require('dns');
const net = require('net');
const { URL } = require('url');
const {
  normalizeArabicDigits,
  normalizeArabicSearchText
} = require('./smart-search');
const {
  applyCommonArabicSpellingFixes,
  isGenericCategoryFolderTitle,
  lookupArabicSeriesAliases
} = require('./poster-aliases');

const DEFAULT_TIMEOUT_MS = 4500;
const DEFAULT_ITEM_TIMEOUT_MS = 14000;
const MAX_IMAGE_BYTES = 6 * 1024 * 1024;
const MAX_JSON_BYTES = 1.5 * 1024 * 1024;
const MAX_HTML_BYTES = 512 * 1024;
const MAX_REDIRECTS = 3;
const USER_AGENT = 'AlkamelStrahaPosterFetcher/2.3 (Local LAN Media Server)';

const MIN_API_CONFIDENCE = 45;
const MIN_WIKI_CONFIDENCE = 52;
const MIN_WEB_CONFIDENCE = 58;

const RELEASE_NOISE_RE = new RegExp(
  '(?:^|[\\s._\\-\\(\\)\\[\\]{}،,])(' +
    [
      '2160p', '1080p', '720p', '480p', '360p', '4k', '8k', 'uhd', 'fhd', 'hd', 'sd',
      'web-?dl', 'web-?rip', 'blu-?ray', 'brrip', 'bdrip', 'hdrip', 'hdtv', 'tvrip', 'dvdrip',
      'hdcam', 'camrip', 'cam', 'ts', 'telesync', 'remux', 'proper', 'repack', 'complete',
      'x264', 'x265', 'h\\.?264', 'h\\.?265', 'hevc', 'avc', 'xvid', 'divx', '10bit', '8bit',
      'aac(?:2\\.0|5\\.1)?', 'ac3', 'ddp?5\\.1', 'dts', 'atmos', 'mp3',
      'extended', 'unrated', 'directors?\\s*cut', 'theatrical', 'dual\\s*audio', 'multi',
      'subbed', 'dubbed', 'arabic', 'eng', 'sub',
      'arabseed', 'egybest', 'mycima', 'wecima', 'akwam', 'cima4u', 'cimaclub', 'faselhd',
      'shahid', 'netflix', 'mbc', 'osn', 'watchit', 'yts', 'rarbg', 'yify', 'ettv',
      's\\d{1,2}e\\d{1,3}', 's\\d{1,2}', 'season[\\s._\\-]*\\d{1,2}', 'part[\\s._\\-]*\\d{1,2}',
      'vol(?:ume)?[\\s._\\-]*\\d{1,2}', 'ep(?:isode)?[\\s._\\-]*\\d{1,3}'
    ].join('|') +
    ')(?=$|[\\s._\\-\\(\\)\\[\\]{}،,])',
  'gi'
);

const ARABIC_ORDINAL_OR_NUM =
  '(?:الاول|الأول|الثاني|الثالث|الرابع|الخامس|السادس|السابع|الثامن|التاسع|العاشر|\\d{1,3})';

const ARABIC_NOISE_RE = new RegExp(
  '(?:^|[\\s._\\-\\(\\)\\[\\]{}،,])(' +
    [
      'مترجم(?:ة|ه)?', 'مدبلج(?:ة|ه)?', 'كامل(?:ة|ه)?',
      'بالعربي(?:ة|ه)?', 'سبيستون', 'سبستون', 'كرتون\\s*زمان',
      'دبلج(?:ة|ه)\\s*(?:سوري(?:ة|ه)|مصري(?:ة|ه)|عربي(?:ة|ه)|الزهر(?:ة|ه))',
      'نسخ(?:ة|ه)\\s*الزهر(?:ة|ه)', 'بدون\\s*تقطيع',
      'اون\\s*لاين', 'أون\\s*لاين', 'اونلاين', 'أونلاين',
      'حصري(?:ا|اً)?', 'جود(?:ة|ه)\\s*عالي(?:ة|ه)', 'نسخ(?:ة|ه)\\s*اصلي(?:ة|ه)', 'نسخ(?:ة|ه)\\s*أصلي(?:ة|ه)',
      'بدون\\s*حذف', 'مشاهد(?:ة|ه)', 'تحميل', 'مباشر', 'مجان(?:ا|اً)', 'فائق(?:ة|ه)',
      `الموسم[\\s._\\-]*${ARABIC_ORDINAL_OR_NUM}`,
      `موسم[\\s._\\-]*${ARABIC_ORDINAL_OR_NUM}`,
      `الجزء[\\s._\\-]*${ARABIC_ORDINAL_OR_NUM}`,
      `جزء[\\s._\\-]*${ARABIC_ORDINAL_OR_NUM}`,
      'ج[\\s._\\-]*\\d{1,2}',
      'م[\\s._\\-]*\\d{1,2}',
      'الحلق(?:ة|ه)[\\s._\\-]*\\d{1,4}',
      'حلق(?:ة|ه)[\\s._\\-]*\\d{1,4}',
      'ح[\\s._\\-]*\\d{1,4}',
      'حلقات'
    ].join('|') +
    ')(?=$|[\\s._\\-\\(\\)\\[\\]{}،,])',
  'gi'
);

// Trailing/wrapping Arabic language/category qualifiers stripped ONLY when a real title remains
const ARABIC_QUALIFIER_TAIL_RE = /(?:^|\s)(?:عربي(?:ة|ه)?|اجنبي(?:ة|ه)?|أجنبي(?:ة|ه)?|مصري(?:ة|ه)?|هندي(?:ة|ه)?|تركي(?:ة|ه)?|كوري(?:ة|ه)?|خليجي(?:ة|ه)?|شامي(?:ة|ه)?|رمضان)(?=$|\s)/gi;

const SEASON_PART_ONLY_RE = new RegExp(
  '^(?:' +
    `الجزء[\\s._\\-]*${ARABIC_ORDINAL_OR_NUM}|` +
    `جزء[\\s._\\-]*${ARABIC_ORDINAL_OR_NUM}|` +
    `الموسم[\\s._\\-]*${ARABIC_ORDINAL_OR_NUM}|` +
    `موسم[\\s._\\-]*${ARABIC_ORDINAL_OR_NUM}|` +
    'ج[\\s._\\-]*\\d{1,2}|م[\\s._\\-]*\\d{1,2}|' +
    'season[\\s._\\-]*\\d{1,2}|part[\\s._\\-]*\\d{1,2}|s\\d{1,2}(?:e\\d{1,3})?|' +
    'مدبلج(?:ة|ه)?|مترجم(?:ة|ه)?|كامل(?:ة|ه)?|hd|fhd|1080p|720p' +
    ')$',
  'i'
);

const MEDIA_PREFIX_RE = /^(?:فيلم|فلم|افلام|أفلام|مسلسل|مسلسلات|انمي|أنمي|كرتون|كارتون|رسوم\s*متحركة|برنامج|برامج|وثائقي|وثائقيات|مسرحية|مسرحيه|movie|film|series|anime|program|show)\s+/i;
const VIDEO_EXT_RE = /\.(?:mp4|mkv|avi|mov|wmv|flv|webm|m4v|ts|mpg|mpeg|3gp|ogv|rm|rmvb)$/i;
const TRAILING_WEAK_TOKENS = new Set([
  'the', 'of', 'and', 'in', 'on', 'at', 'to', 'for', 'a', 'an', 'part', 'vol', 'vs', 'with',
  'في', 'من', 'على', 'عن', 'و', 'الجزء', 'جزء', 'الموسم', 'موسم'
]);

const ANIME_SECTION_OR_TITLE_RE = /(?:انمي|أنمي|كرتون|كارتون|رسوم\s*متحرك|سبيستون|سبستون|anime|cartoon|animation|manga)/i;
const PROGRAM_SECTION_OR_TITLE_RE = /(?:برامج|برنامج|تلفزيوني(?:ة|ه)?|وثائقي(?:ات)?|حواري|بودكاست|مقابلات|program|programs|documentary|documentaries|talk\s*show|reality\s*tv)/i;
const SERIES_SECTION_OR_TITLE_RE = /(?:مسلسل|مسلسلات|موسم|انمي|أنمي|كرتون|كارتون|رسوم|اطفال|أطفال|مدبلج|رمضان|برامج|تلفزيون|series|anime|cartoon|tv|shows|season)/i;

// Context & anti-junk filters for web image fallback & Wikipedia verification
const MEDIA_CONTEXT_RE = new RegExp(
  '(?:' +
    '\\b(?:poster|posters|anime|series|tv|tvshow|tv\\s*series|show|program|documentary|cover|box\\s*art|key\\s*art|mal|myanimelist|anilist|imdb|tmdb|themoviedb|tvmaze|thetvdb|fanart|fandom|wikia|crunchyroll|netflix|shahid|spacetoon|cartoon|season|episode|animated|animation|manga|dvd|bluray|blu-ray|movie|film|cinema|watch|streaming)\\b' +
    '|(?:بوستر|غلاف|مسلسل|مسلسلات|أنمي|انمي|كرتون|كارتون|رسوم\\s*متحركة|حلقات|الموسم|الجزء|فيلم|أفلام|برنامج|برامج|وثائقي|تلفزيوني|سبيستون|سبستون|الزهرة|مدبلج|مترجم|شاهد|سينما|السينما)' +
  ')',
  'i'
);

const WIKI_MEDIA_CONTEXT_RE = new RegExp(
  '(?:' +
    '\\b(?:television|tv\\s*series|animated|animation|anime|manga|cartoon|series|film|movie|episodes|broadcast|studio|sitcom|miniseries|show|program|documentary|aired|directed\\s+by|starring|cinema|box\\s*office)\\b' +
    '|(?:مسلسل|أنمي|انمي|رسوم\\s*متحركة|كرتون|مانغا|مانجا|تلفزيوني|تلفزيونية|حلقات|فيلم|أفلام|برنامج|برامج|وثائقي|عرض\\s*لأول\\s*مرة|إنتاج|استوديو|بطولة|إخراج|سينما|دبلج|الزهرة|سبيستون)' +
  ')',
  'i'
);

const JUNK_WEB_IMAGE_RE = new RegExp(
  '(?:' +
    'shutterstock|istockphoto|gettyimages|dreamstime|depositphotos|123rf|alamy|freepik|vecteezy|' +
    'pngtree|pngwing|clipart|cleanpng|kissclipart|kindpng|stickpng|iconfinder|flaticon|icons8|' +
    'shopify|aliexpress|alibaba|ebay\\.|etsy\\.|walmart|noon\\.com|jumia|temu\\.com|shein\\.com|mercari|' +
    '\\b(?:logo|logos|favicon|icon|icons|sprite|badge|watermark|placeholder|avatar|banner[-_ ]?ad|costume|halloween|t-?shirt|hoodie|mug|plush|figurine|keychain|sticker|pillow|phone\\s*case|for\\s*sale|buy\\s*online|wildlife|safari|zoo|national\\s*geographic|panthera|lion\\s+cub|bengal\\s+tiger|siberian\\s+tiger)\\b' +
    '|(?:شعار|أيقونة|للبيع|متجر\\s*الكتروني|حديقة\\s*الحيوان|الحياة\\s*البرية|قناع\\s*للحفلات|ملابس\\s*تنكرية)' +
  ')',
  'i'
);

const REJECT_REASON_AR = {
  GENERIC_CATEGORY_FOLDER: 'مجلد تصنيفي عام وليس عنوان عمل فني — تم استبعاده من البحث',
  GENERIC_YEAR_OR_NUMBER_FOLDER: 'مجلد سنة/رقم تصنيفي عام — تم استبعاده من البحث',
  SECTION_NAME_CONTAINER: 'مجلد باسم القسم نفسه — تم استبعاده من البحث',
  EMPTY_CLEAN_TITLE: 'العنوان فارغ بعد التنظيف',
  OFFLINE: 'لا يوجد اتصال بالإنترنت',
  LOW_CONFIDENCE_NO_MATCH: 'لم يُعثر على غلاف مطابق موثوق (ثقة منخفضة أو خارج سياق القسم)',
  DOWNLOAD_VALIDATION_FAILED: 'تعذّر التحقق من سلامة ملف الصورة أو أبعادها',
  ITEM_TIMEOUT: 'تجاوز المهلة المحددة للمصادر الخارجية — تم التخطي تلقائياً',
  ABORTED: 'تم إيقاف العملية بواسطة المستخدم'
};

function formatRejectReasonAr(code, fallback = '') {
  return REJECT_REASON_AR[code] || fallback || 'لم يُعثر على غلاف مطابق موثوق';
}

function normalizeSpaces(str) {
  return String(str || '').replace(/\s+/g, ' ').trim();
}

function stripOptionalArabicQualifiers(str) {
  const s = normalizeSpaces(str);
  if (!s || !/[\u0600-\u06FF]/.test(s)) return s;
  const candidate = normalizeSpaces(s.replace(ARABIC_QUALIFIER_TAIL_RE, ' '));
  return candidate.length >= 2 ? candidate : s;
}

function cleanSingleSegment(raw) {
  let s = normalizeArabicDigits(String(raw || '')).replace(VIDEO_EXT_RE, '');
  const withoutBrackets = s.replace(/[\(\[\{【《][^)\]\}】》]{0,80}[\)\]\}】》]/g, ' ');
  s = normalizeSpaces(withoutBrackets).length >= 2 ? withoutBrackets : s.replace(/[\(\[\{【《\)\]\}】》]/g, ' ');
  s = s.replace(/(?:^|[\s._\-])(?:19\d{2}|20\d{2})(?=$|[\s._\-])/g, ' ');
  s = s.replace(RELEASE_NOISE_RE, ' ');
  s = s.replace(ARABIC_NOISE_RE, ' ');
  s = s.replace(/[_\.\-\|\/\\:;~!?*#@+=,"'`«»•·–—،]+/g, ' ');
  s = normalizeSpaces(s);
  s = s.replace(RELEASE_NOISE_RE, ' ');
  s = s.replace(ARABIC_NOISE_RE, ' ');
  s = normalizeSpaces(s);
  s = normalizeSpaces(s.replace(MEDIA_PREFIX_RE, ''));
  s = stripOptionalArabicQualifiers(s);
  return applyCommonArabicSpellingFixes(s);
}

function trimWeakTrailingWords(words) {
  const arr = [...words];
  while (arr.length > 2 && TRAILING_WEAK_TOKENS.has(arr[arr.length - 1].toLowerCase())) {
    arr.pop();
  }
  return arr;
}

/**
 * Determine canonical content kind across ALL portal sections:
 * 'anime' | 'series' | 'program' | 'movie'
 */
function resolvePosterContentKind(itemInfo = {}, cleaned = null) {
  const secType = String(itemInfo?.sectionType || '').toLowerCase();
  const secName = String(itemInfo?.sectionName || '');
  const parentTitle = String(itemInfo?.parentTitle || '');
  const title = String(itemInfo?.title || '');
  const combinedHint = `${secName} ${parentTitle} ${title}`;
  const isExplicitMovieSection = secType === 'movies' || secType === 'movie';

  if (
    itemInfo?.isAnime ||
    ANIME_SECTION_OR_TITLE_RE.test(`${secType} ${combinedHint}`) ||
    cleaned?.mediaHint === 'anime'
  ) {
    return 'anime';
  }
  if (
    itemInfo?.isProgram ||
    secType === 'programs' ||
    secType === 'program' ||
    secType === 'tv_programs' ||
    (!isExplicitMovieSection && PROGRAM_SECTION_OR_TITLE_RE.test(`${secType} ${secName} ${parentTitle}`)) ||
    cleaned?.mediaHint === 'program'
  ) {
    return 'program';
  }
  if (
    itemInfo?.isSeries ||
    secType === 'series' ||
    (!isExplicitMovieSection && SERIES_SECTION_OR_TITLE_RE.test(`${secName} ${parentTitle}`)) ||
    cleaned?.mediaHint === 'series'
  ) {
    return 'series';
  }
  return 'movie';
}

/**
 * Build ordered multi-stage fallback search plan:
 * - Stage 1: Full cleaned title + year (if year exists)
 *   (+ canonical aliases prioritized first for Arabic dubbed classic anime/series!)
 * - Stage 2: Full cleaned title without year (+ distinct Latin/Arabic script extract)
 * - Stage 3: Progressively shortened core prefix (subtitle prefix, first 3 words, first 2 words)
 *   for long titles (> 2 words), e.g. "Agent Shaan Elite Pursuit (2026)" -> "Agent Shaan"
 * - Stage 4 (synonyms/altTitles): International / English / alternate titles for Arabic movies,
 *   programs, series, or items with DB altTitles / search-synonyms.json entries.
 */
function buildProgressiveSearchStages(cleaned, opts = {}) {
  const stages = [];
  if (!cleaned || cleaned.isGenericCategory) return stages;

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

  const aliasQueries = Array.isArray(cleaned.aliasQueries) ? cleaned.aliasQueries : [];
  const isAnimeOrDubbedSeries = Boolean(
    aliasQueries.length > 0 && (
      opts.isAnime ||
      opts.isSeries ||
      cleaned.mediaHint === 'anime' ||
      cleaned.mediaHint === 'series'
    )
  );

  // For Arabic dubbed classic anime/series, prioritize canonical English/Romaji aliases first
  // so AniList / Jikan / TMDB TV hit accurately on Stage 1.
  if (isAnimeOrDubbedSeries) {
    for (const aq of aliasQueries.slice(0, 3)) {
      pushStage(1, 'alias_canonical', aq, cleaned.year || null);
    }
  }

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

  // Stage 4: Synonyms & alternate/international titles (for movies, programs, non-prioritized aliases)
  if (!isAnimeOrDubbedSeries && aliasQueries.length > 0) {
    for (const aq of aliasQueries.slice(0, 4)) {
      if (aq.toLowerCase() === primary.toLowerCase()) continue;
      if (cleaned.year) {
        pushStage(4, 'synonym_alias', aq, cleaned.year);
      }
      pushStage(4, 'synonym_alias', aq, null);
    }
  }

  return stages;
}

/**
 * Clean movie/series/anime/program title for accurate online poster search:
 * - Normalizes Arabic-Indic digits, hamza/alef/teh marbuta, and strips release/season/part/language noise.
 * - Detects generic category folders ("2025 عربي", "افلام عربي", "مسلسلات رمضان 2026") so they are skipped.
 * - Resolves aliases & alternate titles from DB altTitles, poster-aliases.js, and search-synonyms.json.
 * - Generates progressive multi-stage search queries.
 */
function cleanMediaTitleForPosterSearch(rawTitle, opts = {}) {
  const original = String(rawTitle || '').trim();
  if (!original) {
    return {
      original: '',
      cleanTitle: '',
      coreTitle: '',
      normalizedKey: '',
      latinTitle: '',
      arabicTitle: '',
      subtitlePrefix: '',
      year: null,
      mediaHint: '',
      isGenericCategory: true,
      genericReason: 'EMPTY_TITLE',
      aliasMatch: null,
      aliasQueries: [],
      queries: [],
      shortQueries: [],
      stages: []
    };
  }

  // Check generic category/container folder BEFORE stripping everything away
  const genericCheck = isGenericCategoryFolderTitle(original, {
    sectionName: opts.sectionName || '',
    itemType: opts.itemType || ''
  });
  if (genericCheck.isGeneric) {
    return {
      original,
      cleanTitle: '',
      coreTitle: '',
      normalizedKey: normalizeArabicSearchText(original),
      latinTitle: '',
      arabicTitle: '',
      subtitlePrefix: '',
      year: null,
      mediaHint: '',
      isGenericCategory: true,
      genericReason: genericCheck.reason,
      aliasMatch: null,
      aliasQueries: [],
      queries: [],
      shortQueries: [],
      stages: []
    };
  }

  let s = normalizeArabicDigits(original).replace(VIDEO_EXT_RE, '');

  const yearMatch = s.match(/(?:^|[\s._\-\(\[\{])((?:19|20)\d{2})(?=$|[\s._\-\)\]\}])/);
  const year = yearMatch ? Number.parseInt(yearMatch[1], 10) : null;

  // Detect explicit subtitle separator before cleaning (e.g. "Agent Shaan: Elite Pursuit" or "Title - Subtitle"),
  // while ignoring season/part/quality suffixes like "الفتى النبيل-الجزء-1" or "Show - Season 1".
  let subtitlePrefix = '';
  const subSplit = s.match(/^([^:–—\-]{3,60}?)(?:\s*[:–—]\s*|\s+-\s+)(.+)$/);
  if (subSplit && subSplit[1] && subSplit[2] && !SEASON_PART_ONLY_RE.test(normalizeSpaces(subSplit[2]))) {
    const cleanedPref = cleanSingleSegment(subSplit[1]);
    if (cleanedPref.length >= 3) subtitlePrefix = cleanedPref;
  }

  // Strip bracketed segments first (unless stripping removes everything)
  const withoutBrackets = s.replace(/[\(\[\{【《][^)\]\}】》]{0,80}[\)\]\}】》]/g, ' ');
  s = normalizeSpaces(withoutBrackets).length >= 2 ? withoutBrackets : s.replace(/[\(\[\{【《\)\]\}】》]/g, ' ');

  // Remove years like 1999, 2024, 2026
  s = s.replace(/(?:^|[\s._\-])(?:19\d{2}|20\d{2})(?=$|[\s._\-])/g, ' ');

  // Remove release quality tags and Arabic/series season/part/episode qualifiers (works across spaces, hyphens, underscores)
  s = s.replace(RELEASE_NOISE_RE, ' ');
  s = s.replace(ARABIC_NOISE_RE, ' ');

  // Replace separators and stray symbols with spaces
  s = s.replace(/[_\.\-\|\/\\:;~!?*#@+=,"'`«»•·–—،]+/g, ' ');
  s = normalizeSpaces(s);

  // Run noise stripping a second time in case symbols/hyphens surrounded a noise token
  s = s.replace(RELEASE_NOISE_RE, ' ');
  s = s.replace(ARABIC_NOISE_RE, ' ');
  s = normalizeSpaces(s);

  // Strip dangling trailing Arabic noise keywords like standalone "الجزء" / "الموسم"
  s = s.replace(/\s+(?:الجزء|جزء|الموسم|موسم|الحلقة|الحلقه|حلقة|حلقه)$/i, '').trim();

  if (s.length < 2) {
    s = normalizeSpaces(normalizeArabicDigits(original).replace(VIDEO_EXT_RE, '').replace(/[_\.\-\|\/\\:;~!?*#@+=,\(\)\[\]\{\}]+/g, ' '));
  }

  let coreTitle = normalizeSpaces(s.replace(MEDIA_PREFIX_RE, '')) || s;
  let cleanTitle = s;

  // Strip redundant trailing Arabic language/region qualifiers ("فيلم العارف عربي HD" -> "العارف")
  coreTitle = stripOptionalArabicQualifiers(coreTitle);
  cleanTitle = stripOptionalArabicQualifiers(cleanTitle);

  // Apply safe Arabic hamza/spelling fixes ("حكايات ان" -> "حكايات آن", "الليث الابيض" -> "الليث الأبيض")
  coreTitle = applyCommonArabicSpellingFixes(coreTitle);
  cleanTitle = applyCommonArabicSpellingFixes(cleanTitle);

  const latinPart = normalizeSpaces(coreTitle.replace(/[^a-zA-Z0-9\s']/g, ' '));
  const arabicPart = normalizeSpaces(coreTitle.replace(/[^\u0600-\u06FF\s]/g, ' '));

  // Lookup aliases & shared synonyms across ALL content types (Movies, Series, Anime, Programs)
  const aliasRes = lookupArabicSeriesAliases(coreTitle, {
    altTitles: opts.altTitles,
    customAliases: opts.customAliases,
    aliasFilePath: opts.aliasFilePath,
    synonymsFilePath: opts.synonymsFilePath
  });

  const aliasMatch = aliasRes.matched ? aliasRes : null;
  const aliasQueries = aliasMatch ? aliasMatch.aliases.slice(0, 5) : [];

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
    normalizedKey: normalizeArabicSearchText(coreTitle),
    latinTitle: latinPart,
    arabicTitle: arabicPart,
    subtitlePrefix,
    year,
    mediaHint: aliasMatch ? aliasMatch.mediaHint : '',
    isGenericCategory: false,
    genericReason: '',
    aliasMatch,
    aliasQueries,
    queries: candidates.slice(0, 4),
    shortQueries: shortQueries.slice(0, 4),
    stages: []
  };
  result.stages = buildProgressiveSearchStages(result, opts);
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
        if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
          continue;
        }
        if (offset + 2 > buffer.length) break;
        const segLen = buffer.readUInt16BE(offset);
        if (segLen < 2) break;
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
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    ext = '.jpg';
    mime = 'image/jpeg';
  } else if (
    buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47 &&
    buffer[4] === 0x0d && buffer[5] === 0x0a && buffer[6] === 0x1a && buffer[7] === 0x0a
  ) {
    ext = '.png';
    mime = 'image/png';
  } else if (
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

/**
 * Check whether reported or parsed image dimensions are acceptable for a poster/cover.
 * Rejects tiny icons, ultra-wide banners/logos, and ultra-thin strips,
 * while accepting portrait posters (e.g. 600x900) and standard 16:9 covers (e.g. Prime Video 624x351).
 */
function isAcceptablePosterDimensions(width, height, { isWebFallback = false, isSeries = false, isAnime = false, isProgram = false } = {}) {
  const w = Number(width || 0);
  const h = Number(height || 0);
  if (w <= 0 || h <= 0) return { ok: true, reason: 'UNKNOWN_DIMS' };

  if (w < 150 || h < 150) {
    return { ok: false, reason: 'TOO_SMALL_DIMENSIONS' };
  }
  if (isWebFallback && Math.max(w, h) < 220) {
    return { ok: false, reason: 'WEB_THUMBNAIL_TOO_SMALL' };
  }

  const ratio = w / h;
  if (ratio > 2.05 || ratio < 0.38) {
    return { ok: false, reason: 'BAD_ASPECT_RATIO' };
  }
  if (isWebFallback && (isSeries || isAnime || isProgram)) {
    const maxWebRatio = isProgram ? 1.85 : 1.72;
    if (ratio > maxWebRatio) {
      return { ok: false, reason: 'WEB_SERIES_TOO_WIDE' };
    }
    if (Math.abs(ratio - 1) <= 0.08 && w < 280) {
      return { ok: false, reason: 'WEB_SQUARE_ICON' };
    }
  }
  return { ok: true, reason: 'OK' };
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

async function safeHttpRequestBuffer(rawUrl, {
  method = 'GET',
  body = null,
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
  const bodyBuf = body == null ? null : (Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8'));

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

    const reqHeaders = {
      'User-Agent': USER_AGENT,
      Accept: accept,
      'Accept-Encoding': 'identity',
      ...(headers && typeof headers === 'object' ? headers : {})
    };
    if (bodyBuf) {
      reqHeaders['Content-Length'] = String(bodyBuf.length);
    }

    const req = mod.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
        path: `${parsed.pathname || '/'}${parsed.search || ''}`,
        method,
        timeout: timeoutMs,
        headers: reqHeaders
      },
      (res) => {
        const status = Number(res.statusCode || 0);
        if (method === 'GET' && [301, 302, 303, 307, 308].includes(status) && res.headers.location) {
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
          safeHttpRequestBuffer(nextUrl, {
            method: 'GET',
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
    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

async function safeHttpGetBuffer(rawUrl, opts = {}) {
  return safeHttpRequestBuffer(rawUrl, { ...opts, method: 'GET' });
}

async function safeHttpGetJson(url, opts = {}) {
  const res = await safeHttpGetBuffer(url, {
    ...opts,
    maxBytes: MAX_JSON_BYTES,
    accept: 'application/json'
  });
  return JSON.parse(res.buffer.toString('utf8'));
}

async function safeHttpPostJson(url, payload, opts = {}) {
  const body = JSON.stringify(payload || {});
  const res = await safeHttpRequestBuffer(url, {
    ...opts,
    method: 'POST',
    body,
    maxBytes: MAX_JSON_BYTES,
    accept: 'application/json',
    headers: {
      'Content-Type': 'application/json',
      ...(opts.headers && typeof opts.headers === 'object' ? opts.headers : {})
    }
  });
  return JSON.parse(res.buffer.toString('utf8'));
}

function normalizeMatchStr(str) {
  return normalizeArabicSearchText(
    String(str || '')
      .replace(/\(\s*(?:19|20)\d{2}\s*\)/g, ' ')
      .replace(/\[\s*(?:19|20)\d{2}\s*\]/g, ' ')
  );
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
    const minLen = Math.min(qTokens.length, cTokens.length);
    const overlapRatio = hits / minLen;
    const coverageRatio = hits / qTokens.length;
    const blended = overlapRatio * 0.72 + coverageRatio * 0.28;
    const cap = minLen >= 2 && hits >= 2 ? 85 : 68;
    return Math.round(blended * cap);
  };

  const s1 = scoreOne(query, candidateTitle);
  if (!referenceFullTitle || referenceFullTitle === query) return s1;
  return Math.max(s1, scoreOne(referenceFullTitle, candidateTitle));
}

function scoreAgainstTitleList(query, candidateTitles, referenceTitles = []) {
  let best = 0;
  const cList = (Array.isArray(candidateTitles) ? candidateTitles : [candidateTitles]).filter(Boolean);
  const refs = [query, ...(Array.isArray(referenceTitles) ? referenceTitles : [referenceTitles])].filter(Boolean);
  for (const c of cList) {
    for (const r of refs) {
      const s = scoreTitleMatch(r, c);
      if (s > best) best = s;
    }
  }
  return best;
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

/**
 * Strict web-image candidate gatekeeper across ALL content kinds (movie / series / anime / program):
 * Prevents random unrelated photos, wildlife, Halloween products, logos, icons, and banners
 * from ever being accepted as a poster.
 */
function evaluateWebImageCandidate(cand, {
  query = '',
  fullTitle = '',
  aliasQueries = [],
  isSeries = false,
  isAnime = false,
  isProgram = false,
  contentKind = ''
} = {}) {
  const kind = contentKind || (isAnime ? 'anime' : (isProgram ? 'program' : (isSeries ? 'series' : 'movie')));
  const imgUrl = String(cand?.url || cand?.image || '').trim();
  const pageUrl = String(cand?.pageUrl || cand?.sourceUrl || '').trim();
  const title = String(cand?.title || '').trim();
  if (!imgUrl || !/^https?:\/\//i.test(imgUrl)) {
    return { accepted: false, reason: 'INVALID_URL', confidence: 0 };
  }
  if (/\.svg(?:\?|$)/i.test(imgUrl)) {
    return { accepted: false, reason: 'SVG_REJECTED', confidence: 0 };
  }

  const combinedText = `${title} ${pageUrl} ${imgUrl}`;

  if (JUNK_WEB_IMAGE_RE.test(combinedText)) {
    return { accepted: false, reason: 'JUNK_OR_PRODUCT_OR_LOGO', confidence: 0 };
  }

  if (!MEDIA_CONTEXT_RE.test(combinedText)) {
    return { accepted: false, reason: 'MISSING_MEDIA_CONTEXT', confidence: 0 };
  }

  const w = Number(cand?.width || 0);
  const h = Number(cand?.height || 0);
  const dimCheck = isAcceptablePosterDimensions(w, h, {
    isWebFallback: true,
    isSeries: kind === 'series',
    isAnime: kind === 'anime',
    isProgram: kind === 'program'
  });
  if (!dimCheck.ok) {
    return { accepted: false, reason: dimCheck.reason, confidence: 0 };
  }

  const refs = [query, fullTitle, ...(Array.isArray(aliasQueries) ? aliasQueries : [])].filter(Boolean);
  let urlSlug = '';
  try {
    const u = new URL(pageUrl || imgUrl);
    urlSlug = decodeURIComponent(`${u.hostname} ${u.pathname}`).replace(/[_\-\/\.]+/g, ' ');
  } catch (_e) {
    urlSlug = '';
  }
  const titleScore = scoreAgainstTitleList(query, [title, urlSlug], refs);
  if (titleScore < 45) {
    return { accepted: false, reason: 'LOW_TITLE_MATCH', confidence: titleScore };
  }

  const trustedHostBonus = /(?:myanimelist\.net|anilist\.co|tmdb\.org|themoviedb\.org|imdb\.com|media-amazon\.com|tvmaze\.com|thetvdb\.com|elcinema\.com|fandom\.com|wikia\.nocookie\.net)/i.test(combinedText)
    ? 14
    : 6;
  const orientation = w > 0 && h > 0 ? (h > w * 1.08 ? 'portrait' : (w > h * 1.08 ? 'landscape' : 'square')) : 'unknown';
  const portraitBonus = orientation === 'portrait' ? 8 : (orientation === 'square' ? 2 : 0);
  const confidence = Math.min(100, titleScore + trustedHostBonus + portraitBonus);

  if (confidence < MIN_WEB_CONFIDENCE) {
    return { accepted: false, reason: 'BELOW_MIN_CONFIDENCE', confidence };
  }

  return {
    accepted: true,
    reason: 'OK',
    confidence,
    titleScore,
    orientation
  };
}

/**
 * AniList GraphQL API (Zero API key) — Primary anime cover database with high-res portrait posters.
 */
async function searchAniListCandidates(query, opts, fullTitle = '', aliasQueries = []) {
  const cleanQ = normalizeSpaces(query);
  if (cleanQ.length < 2) return [];
  const gql = `
    query ($search: String) {
      Page(page: 1, perPage: 6) {
        media(search: $search, type: ANIME, isAdult: false) {
          id
          title { romaji english native }
          synonyms
          startDate { year }
          coverImage { extraLarge large }
        }
      }
    }
  `;
  const data = await safeHttpPostJson(
    'https://graphql.anilist.co',
    { query: gql, variables: { search: cleanQ } },
    opts
  );
  const results = Array.isArray(data?.data?.Page?.media) ? data.data.Page.media : [];
  const out = [];
  for (const m of results) {
    const imgUrl = String(m?.coverImage?.extraLarge || m?.coverImage?.large || '').trim();
    if (!imgUrl || !/^https:\/\//i.test(imgUrl)) continue;
    const allTitles = [
      m?.title?.english,
      m?.title?.romaji,
      m?.title?.native,
      ...(Array.isArray(m?.synonyms) ? m.synonyms : [])
    ].filter(Boolean);
    const displayTitle = String(m?.title?.english || m?.title?.romaji || m?.title?.native || '').trim();
    const score = scoreAgainstTitleList(cleanQ, allTitles, [fullTitle, ...aliasQueries]);
    if (score < MIN_API_CONFIDENCE) continue;
    out.push({
      url: imgUrl,
      fallbackUrl: m?.coverImage?.large && m.coverImage.large !== imgUrl ? m.coverImage.large : '',
      source: 'anilist',
      title: displayTitle,
      score: Math.min(100, score + 6),
      orientation: 'portrait'
    });
  }
  return rankPosterCandidates(out).slice(0, 4);
}

/**
 * Jikan v4 / MyAnimeList API (Zero API key) — Classic & modern anime covers with multi-language synonyms.
 */
async function searchJikanAnimeCandidates(query, opts, fullTitle = '', aliasQueries = []) {
  const cleanQ = normalizeSpaces(query);
  if (cleanQ.length < 2) return [];
  const url = `https://api.jikan.moe/v4/anime?q=${encodeURIComponent(cleanQ)}&limit=6&sfw=true`;
  const data = await safeHttpGetJson(url, opts);
  const results = Array.isArray(data?.data) ? data.data : [];
  const out = [];
  for (const a of results) {
    const jpg = a?.images?.jpg || {};
    const webp = a?.images?.webp || {};
    const imgUrl = String(jpg.large_image_url || webp.large_image_url || jpg.image_url || '').trim();
    if (!imgUrl || !/^https:\/\//i.test(imgUrl)) continue;
    const allTitles = [
      a?.title,
      a?.title_english,
      a?.title_japanese,
      ...(Array.isArray(a?.title_synonyms) ? a.title_synonyms : []),
      ...(Array.isArray(a?.titles) ? a.titles.map((t) => t?.title) : [])
    ].filter(Boolean);
    const displayTitle = String(a?.title_english || a?.title || '').trim();
    const score = scoreAgainstTitleList(cleanQ, allTitles, [fullTitle, ...aliasQueries]);
    if (score < MIN_API_CONFIDENCE) continue;
    out.push({
      url: imgUrl,
      fallbackUrl: String(jpg.image_url || webp.image_url || '').trim(),
      source: 'jikan-mal',
      title: displayTitle,
      score: Math.min(100, score + 6),
      orientation: 'portrait'
    });
  }
  return rankPosterCandidates(out).slice(0, 4);
}

async function searchTmdbCandidates(query, isSeries, tmdbApiKey, opts, year = null, fullTitle = '', aliasQueries = [], langOverride = '') {
  if (!tmdbApiKey) return [];
  const kind = isSeries ? 'tv' : 'movie';
  const lang = langOverride || (/[\u0600-\u06FF]/.test(query) ? 'ar-SA' : 'en-US');
  const yearParam = year
    ? (isSeries ? `&first_air_date_year=${encodeURIComponent(year)}` : `&year=${encodeURIComponent(year)}`)
    : '';
  const url = `https://api.themoviedb.org/3/search/${kind}?api_key=${encodeURIComponent(tmdbApiKey)}&query=${encodeURIComponent(query)}&language=${encodeURIComponent(lang)}&include_adult=false${yearParam}`;
  const data = await safeHttpGetJson(url, opts);
  const results = Array.isArray(data?.results) ? data.results : [];
  const minScore = isSeries ? 42 : 28;
  const out = [];
  for (const r of results) {
    const title = String(r.title || r.name || r.original_title || r.original_name || '').trim();
    const score = scoreAgainstTitleList(
      query,
      [title, r.original_title || r.original_name || ''],
      [fullTitle, ...aliasQueries]
    );
    if (score < minScore) continue;
    const srcTag = isSeries ? `tmdb-tv${lang === 'ar-EG' ? '-eg' : ''}` : `tmdb${lang === 'ar-EG' ? '-eg' : ''}`;
    if (r.poster_path) {
      out.push({
        url: `https://image.tmdb.org/t/p/w500${r.poster_path}`,
        fallbackUrl: r.backdrop_path ? `https://image.tmdb.org/t/p/w780${r.backdrop_path}` : '',
        source: srcTag,
        title,
        score: Math.max(score, 48),
        orientation: 'portrait'
      });
    } else if (r.backdrop_path) {
      out.push({
        url: `https://image.tmdb.org/t/p/w780${r.backdrop_path}`,
        source: `${srcTag}-backdrop`,
        title,
        score: Math.max(score, 45),
        orientation: 'landscape'
      });
    }
  }
  return rankPosterCandidates(out).slice(0, 4);
}

async function searchOmdbCandidates(query, isSeries, omdbApiKey, opts, year = null, fullTitle = '', aliasQueries = []) {
  if (!omdbApiKey) return [];
  const typeParam = isSeries ? '&type=series' : '&type=movie';
  const yearParam = year ? `&y=${encodeURIComponent(year)}` : '';
  const url = `https://www.omdbapi.com/?apikey=${encodeURIComponent(omdbApiKey)}&s=${encodeURIComponent(query)}${typeParam}${yearParam}`;
  const data = await safeHttpGetJson(url, opts);
  const results = Array.isArray(data?.Search) ? data.Search : [];
  const minScore = isSeries ? 42 : 28;
  const out = [];
  for (const r of results) {
    const poster = String(r.Poster || '').trim();
    if (!poster || poster.toUpperCase() === 'N/A' || !/^https?:\/\//i.test(poster)) continue;
    const title = String(r.Title || '').trim();
    const score = scoreAgainstTitleList(query, [title], [fullTitle, ...aliasQueries]);
    if (score < minScore) continue;
    out.push({
      url: poster.replace(/^http:\/\//i, 'https://'),
      source: isSeries ? 'omdb-series' : 'omdb',
      title,
      score: Math.max(score, 45),
      orientation: 'portrait'
    });
  }
  return rankPosterCandidates(out).slice(0, 4);
}

async function searchImdbSuggestionCandidates(query, isSeries, opts, fullTitle = '', aliasQueries = []) {
  const norm = normalizeSpaces(query).toLowerCase();
  if (norm.length < 2) return [];
  const firstChar = /^[a-z0-9]/.test(norm) ? norm[0] : 'x';
  const slug = encodeURIComponent(norm.slice(0, 60));
  const url = `https://v3.sg.media-imdb.com/suggestion/${firstChar}/${slug}.json`;
  const data = await safeHttpGetJson(url, opts);
  const results = Array.isArray(data?.d) ? data.d : [];
  const minScore = isSeries ? MIN_API_CONFIDENCE : 28;
  const out = [];
  for (const r of results) {
    const imgUrl = String(r?.i?.imageUrl || '').trim();
    if (!imgUrl || !/^https:\/\//i.test(imgUrl)) continue;
    const title = String(r?.l || '').trim();
    const kind = String(r?.qid || r?.q || '').toLowerCase();
    if (kind === 'name' || kind === 'videogame' || (!kind && String(r?.id || '').startsWith('nm'))) continue;
    const isTvKind = /tv|series|mini|anime|cartoon/i.test(kind);
    const isMovieKind = /movie|feature|film/i.test(kind);
    const score = scoreAgainstTitleList(query, [title], [fullTitle, ...aliasQueries]);
    if (score < minScore) continue;
    if (isSeries && isMovieKind && !isTvKind && score < 88) continue;
    const w = Number(r?.i?.width || 0);
    const h = Number(r?.i?.height || 0);
    const orientation = w > 0 && h > 0 ? (h > w * 1.08 ? 'portrait' : (w > h * 1.08 ? 'landscape' : 'square')) : 'unknown';
    const mediaBonus = isSeries && isTvKind ? 8 : (!isSeries && isMovieKind ? 5 : 0);
    out.push({
      url: imgUrl,
      source: isSeries ? 'imdb-tv' : 'imdb',
      title,
      width: w,
      height: h,
      orientation,
      score: Math.min(100, score + mediaBonus)
    });
  }
  return rankPosterCandidates(out).slice(0, 4);
}

async function searchItunesCandidates(query, isSeries, opts, fullTitle = '', aliasQueries = [], country = '') {
  const media = isSeries ? 'tvShow' : 'movie';
  const entity = isSeries ? 'tvSeason' : 'movie';
  const countryParam = country ? `&country=${encodeURIComponent(country)}` : '';
  const url = `https://itunes.apple.com/search?term=${encodeURIComponent(query)}&media=${media}&entity=${entity}&limit=6${countryParam}`;
  const data = await safeHttpGetJson(url, opts);
  const results = Array.isArray(data?.results) ? data.results : [];
  const minScore = isSeries ? MIN_API_CONFIDENCE : 28;
  const out = [];
  for (const r of results) {
    const art = String(r.artworkUrl100 || r.artworkUrl60 || '').trim();
    if (!art) continue;
    const title = String(r.trackName || r.collectionName || '').trim();
    const score = scoreAgainstTitleList(query, [title], [fullTitle, ...aliasQueries]);
    if (score < minScore) continue;
    const hiRes = art.replace(/\/\d+x\d+bb\.(jpg|png|webp)$/i, '/600x900bb.jpg');
    out.push({
      url: hiRes,
      fallbackUrl: art,
      source: isSeries ? 'itunes-tv' : (country ? `itunes-${country}` : 'itunes'),
      title,
      score,
      orientation: 'portrait'
    });
  }
  return rankPosterCandidates(out).slice(0, 3);
}

async function searchTvMazeCandidates(query, opts, fullTitle = '', aliasQueries = [], isAnime = false) {
  const url = `https://api.tvmaze.com/search/shows?q=${encodeURIComponent(query)}`;
  const data = await safeHttpGetJson(url, opts);
  const results = Array.isArray(data) ? data : [];
  const out = [];
  for (const entry of results) {
    const show = entry?.show;
    const img = String(show?.image?.original || show?.image?.medium || '').trim();
    if (!img) continue;
    const score = scoreAgainstTitleList(query, [show?.name || ''], [fullTitle, ...aliasQueries]);
    if (score < 42) continue;
    const genres = Array.isArray(show?.genres) ? show.genres.join(' ') : '';
    const typeStr = String(show?.type || '');
    const animBonus = isAnime && /anime|animation/i.test(`${typeStr} ${genres}`) ? 8 : 2;
    out.push({
      url: img,
      source: 'tvmaze',
      title: show?.name || '',
      score: Math.min(100, score + animBonus),
      orientation: 'portrait'
    });
  }
  return rankPosterCandidates(out).slice(0, 3);
}

async function searchWikipediaCandidates(query, isSeries, opts, fullTitle = '', aliasQueries = [], { isAnime = false, isProgram = false } = {}) {
  const hasArabic = /[\u0600-\u06FF]/.test(query);
  const lang = hasArabic ? 'ar' : 'en';
  const hint = hasArabic
    ? (isAnime ? 'أنمي' : (isProgram ? 'برنامج تلفزيوني' : (isSeries ? 'مسلسل' : 'فيلم')))
    : (isAnime ? 'anime' : (isProgram ? 'TV program' : (isSeries ? 'TV series' : 'film')));
  const searchTerms = [`${query} ${hint}`, query];
  const out = [];
  const seenUrls = new Set();

  for (const term of searchTerms) {
    const url =
      `https://${lang}.wikipedia.org/w/api.php?action=query&generator=search` +
      `&gsrsearch=${encodeURIComponent(term)}&gsrlimit=5&prop=pageimages|extracts` +
      `&piprop=thumbnail&pithumbsize=600&exintro=1&explaintext=1&exchars=260&format=json`;
    const data = await safeHttpGetJson(url, opts);
    const pages = data?.query?.pages ? Object.values(data.query.pages) : [];
    for (const pg of pages) {
      const thumb = String(pg?.thumbnail?.source || '').trim();
      if (!thumb || seenUrls.has(thumb)) continue;
      if (/\.svg(?:\.png)?$/i.test(thumb) || /icon|logo|flag|stub|disambig|map|coat_of_arms/i.test(thumb)) continue;
      const pageTitle = String(pg?.title || '').trim();
      const extract = String(pg?.extract || '').trim();
      const score = scoreAgainstTitleList(query, [pageTitle], [fullTitle, ...aliasQueries]);
      if (score < MIN_WIKI_CONFIDENCE) continue;

      // Require verified media context in page title or intro extract across ALL kinds
      // (blocks wildlife, historical objects, cities, or unrelated person articles!)
      const contextText = `${pageTitle} ${extract}`;
      if (!WIKI_MEDIA_CONTEXT_RE.test(contextText)) continue;
      if (JUNK_WEB_IMAGE_RE.test(`${pageTitle} ${thumb}`)) continue;

      const w = Number(pg?.thumbnail?.width || 0);
      const h = Number(pg?.thumbnail?.height || 0);
      const dimCheck = isAcceptablePosterDimensions(w, h, { isWebFallback: true, isSeries, isAnime, isProgram });
      if (!dimCheck.ok) continue;
      const orientation = w > 0 && h > 0 ? (h > w * 1.08 ? 'portrait' : (w > h * 1.08 ? 'landscape' : 'square')) : 'unknown';
      seenUrls.add(thumb);
      out.push({
        url: thumb,
        source: `wikipedia-${lang}`,
        title: pageTitle,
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
 * Strictly filtered Web Image Search Fallback (DuckDuckGo Images + Wikimedia Commons):
 * - NEVER accepts an arbitrary first result.
 * - Requires verified media/poster context keywords, genuine title match, and safe poster dimensions.
 */
async function searchDuckDuckGoWebImages(query, isSeries, opts, fullTitle = '', { aliasQueries = [], isAnime = false, isProgram = false, contentKind = '' } = {}) {
  const hasArabic = /[\u0600-\u06FF]/.test(query);
  const suffix = hasArabic
    ? (isAnime ? 'بوستر انمي' : (isProgram ? 'بوستر برنامج تلفزيوني' : (isSeries ? 'بوستر مسلسل' : 'بوستر فيلم')))
    : (isAnime ? 'anime poster' : (isProgram ? 'tv show poster' : (isSeries ? 'tv series poster' : 'movie poster')));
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
    const pageUrl = String(r?.url || '').trim();
    const title = String(r?.title || '').trim();
    const w = Number(r?.width || 0);
    const h = Number(r?.height || 0);

    const evalRes = evaluateWebImageCandidate(
      { url: imgUrl, pageUrl, title, width: w, height: h },
      { query, fullTitle, aliasQueries, isSeries, isAnime, isProgram, contentKind }
    );
    if (!evalRes.accepted) continue;

    out.push({
      url: imgUrl,
      fallbackUrl: /^https:\/\//i.test(thumbUrl) ? thumbUrl : '',
      pageUrl,
      source: 'web-image-ddg',
      isWebFallback: true,
      title: title || query,
      width: w,
      height: h,
      orientation: evalRes.orientation,
      score: evalRes.confidence
    });
  }
  return rankPosterCandidates(out).slice(0, 6);
}

async function searchWikimediaCommonsImages(query, isSeries, opts, fullTitle = '', { aliasQueries = [], isAnime = false, isProgram = false, contentKind = '' } = {}) {
  const hint = /[\u0600-\u06FF]/.test(query)
    ? (isAnime ? ' بوستر انمي' : (isProgram ? ' بوستر برنامج' : (isSeries ? ' بوستر مسلسل' : ' بوستر فيلم')))
    : (isAnime ? ' anime poster' : (isProgram ? ' tv show poster' : (isSeries ? ' series poster' : ' film poster')));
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
    const title = String(pg?.title || '').replace(/^File:/i, '').replace(/\.[^.]+$/, '');

    const evalRes = evaluateWebImageCandidate(
      { url: imgUrl, title, width: w, height: h },
      { query, fullTitle, aliasQueries, isSeries, isAnime, isProgram, contentKind }
    );
    if (!evalRes.accepted) continue;

    out.push({
      url: imgUrl,
      source: 'web-image-commons',
      isWebFallback: true,
      title,
      width: w,
      height: h,
      orientation: evalRes.orientation,
      score: evalRes.confidence
    });
  }
  return rankPosterCandidates(out).slice(0, 4);
}

async function searchWebImageFallbackCandidates(stageQueries, isSeries, opts, fullTitle = '', extraCtx = {}) {
  const collected = [];
  const triedQ = new Set();
  for (const q of stageQueries) {
    const cleanQ = normalizeSpaces(q);
    if (cleanQ.length < 2 || triedQ.has(cleanQ.toLowerCase())) continue;
    triedQ.add(cleanQ.toLowerCase());
    if (opts.signal && opts.signal.aborted) break;

    try {
      const ddgHits = await searchDuckDuckGoWebImages(cleanQ, isSeries, opts, fullTitle, extraCtx);
      if (ddgHits.length > 0) {
        collected.push(...ddgHits);
        break;
      }
    } catch (err) {
      if (err?.code === 'ABORTED') throw err;
    }

    try {
      const commonsHits = await searchWikimediaCommonsImages(cleanQ, isSeries, opts, fullTitle, extraCtx);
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
        pageUrl: entry.pageUrl || entry.sourceUrl || '',
        source: entry.source || defaultSource,
        title: entry.title || '',
        width: Number(entry.width || 0),
        height: Number(entry.height || 0),
        orientation: entry.orientation || 'unknown',
        score: entry.score !== undefined ? Number(entry.score) : 90,
        evaluateStrict: Boolean(entry.evaluateStrict),
        isWebFallback: Boolean(entry.isWebFallback)
      });
    }
  }
  return out;
}

/**
 * Download & verify candidate images with confidence, magic-bytes, and dimension gates.
 */
async function downloadBestVerifiedCandidate(candidates, {
  timeoutMs,
  allowLocalhost,
  signal,
  cleaned,
  isSeries = false,
  isAnime = false,
  isProgram = false,
  contentKind = 'movie',
  minConfidence = MIN_API_CONFIDENCE
}) {
  const ranked = rankPosterCandidates(candidates);
  const triedUrls = new Set();
  let bestLandscape = null;
  let networkFailures = 0;
  let rejectedLowConfidence = 0;
  let rejectedBadDims = 0;

  for (const cand of ranked) {
    const isWeb = Boolean(cand.isWebFallback || String(cand.source || '').startsWith('web-image-'));
    const requiredScore = isWeb ? Math.max(minConfidence, MIN_WEB_CONFIDENCE) : minConfidence;
    if (Number(cand.score || 0) < requiredScore) {
      rejectedLowConfidence += 1;
      continue;
    }

    const urlsToTry = [cand.url, cand.fallbackUrl].filter(Boolean);
    for (const targetUrl of urlsToTry) {
      if (triedUrls.has(targetUrl)) continue;
      triedUrls.add(targetUrl);
      if (signal && signal.aborted) {
        return { ok: false, reason: 'ABORTED', networkFailures };
      }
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

        const dimCheck = isAcceptablePosterDimensions(imgCheck.width, imgCheck.height, {
          isWebFallback: isWeb,
          isSeries,
          isAnime,
          isProgram
        });
        if (!dimCheck.ok) {
          rejectedBadDims += 1;
          continue;
        }

        const matchedQuery = cand.matchedQuery || cleaned.coreTitle;
        const verified = {
          ok: true,
          buffer: dl.buffer,
          ext: imgCheck.ext,
          mime: imgCheck.mime,
          width: imgCheck.width,
          height: imgCheck.height,
          orientation: imgCheck.orientation,
          confidence: Number(cand.score || 0),
          contentKind,
          source: cand.source || 'web',
          matchedTitle: cand.title || cleaned.coreTitle,
          matchedStage: cand.matchedStage || null,
          matchedQuery,
          cleanedQuery: matchedQuery,
          cleaned
        };

        if (imgCheck.orientation === 'portrait' || imgCheck.orientation === 'square' || imgCheck.orientation === 'unknown') {
          return { ...verified, networkFailures };
        }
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
  const reason = (rejectedLowConfidence > 0 || rejectedBadDims > 0)
    ? 'LOW_CONFIDENCE_NO_MATCH'
    : 'DOWNLOAD_VALIDATION_FAILED';
  return {
    ok: false,
    reason,
    rejectReason: rejectedBadDims > 0 ? formatRejectReasonAr('BAD_ASPECT_RATIO') : formatRejectReasonAr(reason),
    lowConfidenceRejected: rejectedLowConfidence > 0 || rejectedBadDims > 0,
    networkFailures
  };
}

/**
 * Determine ordered provider plan for any content type & language:
 * - Anime: TMDB TV -> AniList -> Jikan (MAL) -> TVMaze -> OMDb Series -> IMDb TV -> iTunes TV -> Wikipedia
 * - Series: TMDB TV (ar-SA + ar-EG for Arabic) -> OMDb Series -> TVMaze -> IMDb TV -> AniList -> Jikan -> iTunes TV -> Wikipedia
 * - Programs: TMDB TV (ar-SA + ar-EG for Arabic) -> TVMaze -> IMDb TV -> iTunes TV -> Wikipedia
 * - Movies:
 *   * English/Latin: ['tmdb', 'omdb', 'imdb', 'itunes', 'wikipedia'] (preserved 100%)
 *   * Arabic: ['tmdb', 'tmdb-eg', 'wikipedia', 'itunes-eg', 'itunes'] (supports ar/ar-EG Arabic cinema + Stage 4 EN/international fallback!)
 */
function buildProviderExecutionPlan({
  query,
  year = null,
  isSeries = false,
  isAnime = false,
  isProgram = false,
  contentKind = '',
  tmdbApiKey = '',
  omdbApiKey = ''
}) {
  const kind = contentKind || (isAnime ? 'anime' : (isProgram ? 'program' : (isSeries ? 'series' : 'movie')));
  const hasArabic = /[\u0600-\u06FF]/.test(String(query || ''));
  const plan = [];

  if (kind === 'anime') {
    if (tmdbApiKey) {
      plan.push('tmdb-tv');
      if (hasArabic) plan.push('tmdb-tv-eg');
    }
    if (!hasArabic) {
      plan.push('anilist');
      plan.push('jikan-mal');
      plan.push('tvmaze');
      if (omdbApiKey) plan.push('omdb-series');
      plan.push('imdb-tv');
      plan.push('itunes-tv');
    }
    plan.push('wikipedia');
    if (hasArabic) plan.push('itunes-tv');
    return plan;
  }

  if (kind === 'program') {
    if (tmdbApiKey) {
      plan.push('tmdb-tv');
      if (hasArabic) plan.push('tmdb-tv-eg');
    }
    if (!hasArabic) {
      plan.push('tvmaze');
      plan.push('imdb-tv');
      plan.push('itunes-tv');
      plan.push('wikipedia');
    } else {
      plan.push('wikipedia');
      plan.push('itunes-tv');
    }
    return plan;
  }

  if (kind === 'series') {
    if (tmdbApiKey) {
      plan.push('tmdb-tv');
      if (hasArabic) plan.push('tmdb-tv-eg');
    }
    if (omdbApiKey) plan.push('omdb-series');
    if (!hasArabic) {
      plan.push('tvmaze');
      plan.push('imdb-tv');
      plan.push('anilist');
      plan.push('jikan-mal');
      plan.push('itunes-tv');
      plan.push('wikipedia');
    } else {
      plan.push('wikipedia');
      plan.push('itunes-tv');
    }
    return plan;
  }

  // Movies path: English preserves exact proven order; Arabic adds ar-EG cinema support!
  if (tmdbApiKey) {
    plan.push('tmdb');
    if (hasArabic) plan.push('tmdb-eg');
  }
  if (omdbApiKey) plan.push('omdb');
  if (hasArabic) {
    plan.push('wikipedia');
    plan.push('itunes-eg');
    plan.push('itunes');
  } else {
    plan.push('imdb');
    plan.push('itunes');
    plan.push('wikipedia');
  }
  return plan;
}

/**
 * Resolve & download a verified poster image (JPG/PNG/WEBP) across ALL sections
 * (Movies in all languages, Series, Dubbed/Classic Anime, TV Programs, and Sub-folders)
 * with clear diagnostics (`cleanedQuery`, `contentKind`, `source`, `rejectReason`).
 */
async function fetchPosterImageOnline(itemInfo, opts = {}) {
  const timeoutMs = Math.max(1500, Math.min(8000, Number(opts.timeoutMs || DEFAULT_TIMEOUT_MS)));
  const itemTimeoutMs = Math.max(timeoutMs + 1000, Number(opts.itemTimeoutMs || DEFAULT_ITEM_TIMEOUT_MS));
  const itemDeadline = Date.now() + itemTimeoutMs;
  const remainingMs = () => itemDeadline - Date.now();
  const isItemTimedOut = () => remainingMs() <= 350;
  const allowLocalhost = Boolean(opts.allowLocalhost);
  const signal = opts.signal || null;
  const tmdbApiKey = String(opts.tmdbApiKey || process.env.TMDB_API_KEY || '').trim();
  const omdbApiKey = String(opts.omdbApiKey || process.env.OMDB_API_KEY || '').trim();
  const allowWebFallback = opts.allowWebFallback !== false;

  const initialKind = resolvePosterContentKind(itemInfo, null);
  const cleaned = cleanMediaTitleForPosterSearch(itemInfo?.title || '', {
    isSeries: initialKind === 'series' || initialKind === 'anime' || initialKind === 'program',
    isAnime: initialKind === 'anime',
    isProgram: initialKind === 'program',
    sectionName: itemInfo?.sectionName || '',
    itemType: itemInfo?.itemType || '',
    altTitles: itemInfo?.altTitles || opts.altTitles,
    customAliases: opts.customAliases,
    aliasFilePath: opts.aliasFilePath,
    synonymsFilePath: opts.synonymsFilePath
  });

  const contentKind = resolvePosterContentKind(itemInfo, cleaned);
  const isAnime = contentKind === 'anime';
  const isProgram = contentKind === 'program';
  const isSeries = contentKind === 'series' || isAnime || isProgram;

  if (cleaned.isGenericCategory) {
    const code = cleaned.genericReason || 'GENERIC_CATEGORY_FOLDER';
    return {
      ok: false,
      reason: code,
      rejectReason: formatRejectReasonAr(code),
      cleanedQuery: '',
      contentKind,
      source: '',
      offline: false,
      cleaned
    };
  }

  const stages = buildProgressiveSearchStages(cleaned, { isSeries, isAnime, isProgram, contentKind });
  if (!stages.length) {
    return {
      ok: false,
      reason: 'EMPTY_CLEAN_TITLE',
      rejectReason: formatRejectReasonAr('EMPTY_CLEAN_TITLE'),
      cleanedQuery: '',
      contentKind,
      source: '',
      offline: false,
      cleaned
    };
  }

  const primaryQueryUsed = stages[0]?.query || cleaned.coreTitle;
  const candidateUrls = [];
  let networkFailures = 0;
  let totalAttempts = 0;
  let lowConfidenceSeen = false;
  let timedOutSkip = false;
  let lastSourceTried = '';
  let lastQueryTried = primaryQueryUsed;

  // 1) Structured Metadata APIs across progressive stages
  if (typeof opts.customProvider === 'function') {
    for (const st of stages) {
      if (signal && signal.aborted) {
        return { ok: false, reason: 'ABORTED', rejectReason: formatRejectReasonAr('ABORTED'), cleanedQuery: lastQueryTried, contentKind, cleaned };
      }
      if (isItemTimedOut()) {
        timedOutSkip = true;
        break;
      }
      totalAttempts += 1;
      lastQueryTried = st.query;
      lastSourceTried = 'custom';
      try {
        const customRes = await opts.customProvider({
          itemInfo,
          cleaned,
          contentKind,
          isSeries,
          isAnime,
          isProgram,
          stage: st.stage,
          stageKind: st.kind,
          query: st.query,
          year: st.year,
          queryWithYear: st.queryWithYear,
          aliasQueries: cleaned.aliasQueries || [],
          providerPlan: buildProviderExecutionPlan({
            query: st.query,
            year: st.year,
            contentKind,
            isSeries,
            isAnime,
            isProgram,
            tmdbApiKey,
            omdbApiKey
          })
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
        if (err?.code === 'ABORTED') return { ok: false, reason: 'ABORTED', rejectReason: formatRejectReasonAr('ABORTED'), cleanedQuery: lastQueryTried, contentKind, cleaned };
        if (isNetworkOfflineError(err)) networkFailures += 1;
      }
    }
  } else {
    const httpOpts = { timeoutMs, allowLocalhost, signal };
    const triedProviderQueries = new Set();
    const enqueueProvider = (list, key, provName, fn) => {
      if (triedProviderQueries.has(key)) return;
      triedProviderQueries.add(key);
      list.push({ provName, fn });
    };

    for (const st of stages) {
      if (signal && signal.aborted) {
        return { ok: false, reason: 'ABORTED', rejectReason: formatRejectReasonAr('ABORTED'), cleanedQuery: lastQueryTried, contentKind, cleaned };
      }
      if (isItemTimedOut()) {
        timedOutSkip = true;
        break;
      }
      const stageHttpOpts = {
        timeoutMs: Math.min(timeoutMs, Math.max(1200, remainingMs())),
        allowLocalhost,
        signal
      };
      const q = st.query;
      const qLow = q.toLowerCase();
      const yKey = st.year || '';
      const aliasQueries = cleaned.aliasQueries || [];
      lastQueryTried = q;

      const plan = buildProviderExecutionPlan({
        query: q,
        year: st.year,
        contentKind,
        isSeries,
        isAnime,
        isProgram,
        tmdbApiKey,
        omdbApiKey
      });

      const providers = [];
      for (const provId of plan) {
        if (provId === 'tmdb-tv' || provId === 'tmdb') {
          enqueueProvider(providers, `${provId}:${qLow}:${yKey}`, provId, () =>
            searchTmdbCandidates(q, isSeries, tmdbApiKey, stageHttpOpts, st.year, cleaned.coreTitle, aliasQueries)
          );
        } else if (provId === 'tmdb-tv-eg' || provId === 'tmdb-eg') {
          enqueueProvider(providers, `${provId}:${qLow}:${yKey}`, provId, () =>
            searchTmdbCandidates(q, isSeries, tmdbApiKey, stageHttpOpts, st.year, cleaned.coreTitle, aliasQueries, 'ar-EG')
          );
        } else if (provId === 'anilist') {
          enqueueProvider(providers, `anilist:${qLow}`, 'anilist', () =>
            searchAniListCandidates(q, stageHttpOpts, cleaned.coreTitle, aliasQueries)
          );
        } else if (provId === 'jikan-mal') {
          enqueueProvider(providers, `jikan:${qLow}`, 'jikan-mal', () =>
            searchJikanAnimeCandidates(q, stageHttpOpts, cleaned.coreTitle, aliasQueries)
          );
        } else if (provId === 'tvmaze') {
          enqueueProvider(providers, `tvmaze:${qLow}`, 'tvmaze', () =>
            searchTvMazeCandidates(q, stageHttpOpts, cleaned.coreTitle, aliasQueries, isAnime)
          );
        } else if (provId === 'omdb-series' || provId === 'omdb') {
          enqueueProvider(providers, `${provId}:${qLow}:${yKey}`, provId, () =>
            searchOmdbCandidates(q, isSeries, omdbApiKey, stageHttpOpts, st.year, cleaned.coreTitle, aliasQueries)
          );
        } else if (provId === 'imdb-tv' || provId === 'imdb') {
          enqueueProvider(providers, `${provId}:${qLow}`, provId, () =>
            searchImdbSuggestionCandidates(q, isSeries, stageHttpOpts, cleaned.coreTitle, aliasQueries)
          );
        } else if (provId === 'itunes-eg') {
          const itq = st.year ? st.queryWithYear : q;
          enqueueProvider(providers, `itunes-eg:${itq.toLowerCase()}`, 'itunes-eg', () =>
            searchItunesCandidates(itq, isSeries, stageHttpOpts, cleaned.coreTitle, aliasQueries, 'eg')
          );
        } else if (provId === 'itunes-tv' || provId === 'itunes') {
          const itq = st.year ? st.queryWithYear : q;
          enqueueProvider(providers, `${provId}:${itq.toLowerCase()}`, provId, () =>
            searchItunesCandidates(itq, isSeries, stageHttpOpts, cleaned.coreTitle, aliasQueries)
          );
        } else if (provId === 'wikipedia') {
          enqueueProvider(providers, `wiki:${qLow}`, 'wikipedia', () =>
            searchWikipediaCandidates(q, isSeries, stageHttpOpts, cleaned.coreTitle, aliasQueries, { isAnime, isProgram })
          );
        }
      }

      const stageHits = [];
      for (const { provName, fn } of providers) {
        if (signal && signal.aborted) {
          return { ok: false, reason: 'ABORTED', rejectReason: formatRejectReasonAr('ABORTED'), cleanedQuery: lastQueryTried, contentKind, cleaned };
        }
        if (isItemTimedOut()) {
          timedOutSkip = true;
          break;
        }
        totalAttempts += 1;
        lastSourceTried = provName;
        try {
          const hits = await fn();
          if (hits && hits.length > 0) {
            const tagged = hits.map((h) => ({ ...h, matchedStage: st.stage, matchedQuery: q }));
            stageHits.push(...tagged);
            candidateUrls.push(...tagged);
            if (tagged[0].score >= 78 && inferCandidateOrientation(tagged[0]) === 'portrait') {
              break;
            }
          }
        } catch (err) {
          if (err?.code === 'ABORTED') return { ok: false, reason: 'ABORTED', rejectReason: formatRejectReasonAr('ABORTED'), cleanedQuery: lastQueryTried, contentKind, cleaned };
          if (isNetworkOfflineError(err)) {
            networkFailures += 1;
            if (networkFailures >= 3 && candidateUrls.length === 0) {
              return {
                ok: false,
                reason: 'OFFLINE',
                rejectReason: formatRejectReasonAr('OFFLINE'),
                cleanedQuery: primaryQueryUsed,
                contentKind,
                source: lastSourceTried,
                offline: true,
                cleaned
              };
            }
          }
        }
      }

      if (stageHits.length > 0 && rankPosterCandidates(stageHits)[0].score >= 65) {
        break;
      }
    }
  }

  // Try downloading & verifying Movie/TV/Anime/Program API candidates first
  if (candidateUrls.length > 0) {
    const dlRes = await downloadBestVerifiedCandidate(candidateUrls, {
      timeoutMs,
      allowLocalhost,
      signal,
      cleaned,
      isSeries,
      isAnime,
      isProgram,
      contentKind,
      minConfidence: isSeries ? MIN_API_CONFIDENCE : 28
    });
    networkFailures += dlRes.networkFailures || 0;
    if (dlRes.ok) return dlRes;
    if (dlRes.reason === 'ABORTED') return { ok: false, reason: 'ABORTED', rejectReason: formatRejectReasonAr('ABORTED'), cleanedQuery: primaryQueryUsed, contentKind, cleaned };
    if (dlRes.lowConfidenceRejected) lowConfidenceSeen = true;
  }

  // 2) Strictly Filtered Web Image Search Fallback (only when structured APIs found no usable poster and time budget allows)
  if (allowWebFallback && !isItemTimedOut() && !(totalAttempts > 0 && networkFailures >= totalAttempts && candidateUrls.length === 0)) {
    const fallbackQueries = [];
    if (isSeries || isAnime || isProgram) {
      for (const aq of cleaned.aliasQueries || []) fallbackQueries.push(aq);
    }
    if (cleaned.coreTitle) fallbackQueries.push(cleaned.year ? `${cleaned.coreTitle} ${cleaned.year}` : cleaned.coreTitle);
    if (cleaned.coreTitle && cleaned.year) fallbackQueries.push(cleaned.coreTitle);
    for (const sq of cleaned.shortQueries || []) fallbackQueries.push(sq);
    if (!isSeries && !isAnime && !isProgram) {
      for (const aq of cleaned.aliasQueries || []) fallbackQueries.push(aq);
    }

    let webCandidates = [];
    if (typeof opts.webFallbackProvider === 'function') {
      totalAttempts += 1;
      lastSourceTried = 'web-fallback';
      try {
        const resWeb = await opts.webFallbackProvider({
          itemInfo,
          cleaned,
          contentKind,
          isSeries,
          isAnime,
          isProgram,
          queries: fallbackQueries
        });
        const rawEntries = normalizeCustomProviderEntries(resWeb, 'web-fallback');
        for (const entry of rawEntries) {
          const shouldStrictEval = Boolean(
            entry.evaluateStrict ||
            entry.title ||
            entry.pageUrl ||
            String(entry.source || '').startsWith('web-image-')
          );
          if (shouldStrictEval) {
            const evalRes = evaluateWebImageCandidate(entry, {
              query: fallbackQueries[0] || cleaned.coreTitle,
              fullTitle: cleaned.coreTitle,
              aliasQueries: cleaned.aliasQueries || [],
              isSeries,
              isAnime,
              isProgram,
              contentKind
            });
            if (!evalRes.accepted) {
              lowConfidenceSeen = true;
              continue;
            }
            webCandidates.push({
              ...entry,
              isWebFallback: true,
              orientation: evalRes.orientation !== 'unknown' ? evalRes.orientation : entry.orientation,
              score: evalRes.confidence,
              matchedStage: 4,
              matchedQuery: fallbackQueries[0] || cleaned.coreTitle
            });
          } else {
            webCandidates.push({
              ...entry,
              matchedStage: 4,
              matchedQuery: fallbackQueries[0] || cleaned.coreTitle
            });
          }
        }
      } catch (err) {
        if (err?.code === 'ABORTED') return { ok: false, reason: 'ABORTED', rejectReason: formatRejectReasonAr('ABORTED'), cleanedQuery: primaryQueryUsed, contentKind, cleaned };
        if (isNetworkOfflineError(err)) networkFailures += 1;
      }
    } else if (typeof opts.customProvider !== 'function') {
      totalAttempts += 1;
      lastSourceTried = 'web-image-fallback';
      try {
        webCandidates = (await searchWebImageFallbackCandidates(
          fallbackQueries.slice(0, 3),
          isSeries,
          { timeoutMs: Math.min(timeoutMs, Math.max(1500, remainingMs())), allowLocalhost, signal },
          cleaned.coreTitle,
          { aliasQueries: cleaned.aliasQueries || [], isAnime, isProgram, contentKind }
        )).map((c) => ({
          ...c,
          isWebFallback: true,
          matchedStage: 4,
          matchedQuery: fallbackQueries[0] || cleaned.coreTitle
        }));
      } catch (err) {
        if (err?.code === 'ABORTED') return { ok: false, reason: 'ABORTED', rejectReason: formatRejectReasonAr('ABORTED'), cleanedQuery: primaryQueryUsed, contentKind, cleaned };
        if (isNetworkOfflineError(err)) networkFailures += 1;
      }
    }

    if (webCandidates.length > 0) {
      const webDl = await downloadBestVerifiedCandidate(webCandidates, {
        timeoutMs: Math.min(timeoutMs, Math.max(1500, remainingMs())),
        allowLocalhost,
        signal,
        cleaned,
        isSeries,
        isAnime,
        isProgram,
        contentKind,
        minConfidence: isSeries || isAnime || isProgram ? MIN_WEB_CONFIDENCE : 50
      });
      networkFailures += webDl.networkFailures || 0;
      if (webDl.ok) return webDl;
      if (webDl.reason === 'ABORTED') return { ok: false, reason: 'ABORTED', rejectReason: formatRejectReasonAr('ABORTED'), cleanedQuery: primaryQueryUsed, contentKind, cleaned };
      if (webDl.lowConfidenceRejected) lowConfidenceSeen = true;
    }
  }

  if (lowConfidenceSeen) {
    return {
      ok: false,
      reason: 'LOW_CONFIDENCE_NO_MATCH',
      rejectReason: formatRejectReasonAr('LOW_CONFIDENCE_NO_MATCH'),
      lowConfidenceRejected: true,
      cleanedQuery: primaryQueryUsed,
      contentKind,
      source: lastSourceTried,
      offline: false,
      cleaned
    };
  }
  if (candidateUrls.length === 0) {
    const offline = totalAttempts > 0 && networkFailures >= totalAttempts;
    const code = offline ? 'OFFLINE' : (timedOutSkip ? 'ITEM_TIMEOUT' : 'LOW_CONFIDENCE_NO_MATCH');
    return {
      ok: false,
      reason: code,
      rejectReason: formatRejectReasonAr(code),
      cleanedQuery: primaryQueryUsed,
      contentKind,
      source: lastSourceTried,
      offline,
      cleaned
    };
  }
  return {
    ok: false,
    reason: 'DOWNLOAD_VALIDATION_FAILED',
    rejectReason: formatRejectReasonAr('DOWNLOAD_VALIDATION_FAILED'),
    cleanedQuery: primaryQueryUsed,
    contentKind,
    source: lastSourceTried,
    cleaned
  };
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
  buildProviderExecutionPlan,
  resolvePosterContentKind,
  isGenericCategoryFolderTitle,
  formatRejectReasonAr,
  scoreTitleMatch,
  evaluateWebImageCandidate,
  isAcceptablePosterDimensions,
  parseImageDimensions,
  rankPosterCandidates,
  detectValidPosterImage,
  fetchPosterImageOnline,
  isValidImageFileOnDisk,
  findLocalDiskPosterNearItem,
  resolveFolderPosterTargetPath,
  writeBufferAtomically,
  isNetworkOfflineError,
  ANIME_SECTION_OR_TITLE_RE,
  PROGRAM_SECTION_OR_TITLE_RE,
  SERIES_SECTION_OR_TITLE_RE,
  MIN_API_CONFIDENCE,
  MIN_WEB_CONFIDENCE
};
