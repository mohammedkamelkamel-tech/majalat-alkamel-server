'use strict';

const fs = require('fs');
const path = require('path');
const { normalizeArabicSearchText } = require('./smart-search');

/**
 * Unified Arabic/Latin canonical lookup key shared with Smart Search:
 * - Converts Arabic-Indic numerals (٠-٩ / ۰-۹ -> 0-9)
 * - Strips Tashkeel/diacritics & Tatweel
 * - Unifies Alef/Hamza (أ إ آ ٱ -> ا), Teh Marbuta (ة ۀ -> ه), Alef Maksura (ى ی -> ي), (ؤ -> و), (ئ -> ي)
 * - Unifies Persian/regional variants & strips punctuation
 */
function normalizeAliasKey(raw) {
  return normalizeArabicSearchText(raw);
}

/**
 * Targeted Arabic spelling/hamza corrections for common folder/file naming typos
 * (e.g. "حكايات ان" -> "حكايات آن", "ان ذات الشعر" -> "آن ذات الشعر").
 */
const COMMON_ARABIC_SPELLING_FIXES = [
  [/^(حكايات|مغامرات)\s+ان(?=$|\s)/i, '$1 آن'],
  [/^ان\s+(ذات\s+الشعر|شيرلي)/i, 'آن $1'],
  [/\bالليث\s+الابيض\b/g, 'الليث الأبيض'],
  [/\bعهد\s+الاصدقاء\b/g, 'عهد الأصدقاء'],
  [/\bابطال\s+الديجيتال\b/g, 'أبطال الديجيتال'],
  [/\bاجنحه\s+الكاندام\b/g, 'أجنحة الكاندام'],
  [/\bاجنحة\s+الكاندام\b/g, 'أجنحة الكاندام'],
  [/\bاسطوره\s+زورو\b/g, 'أسطورة زورو'],
  [/\bاسطورة\s+زورو\b/g, 'أسطورة زورو'],
  [/\bانا\s+واخي\b/g, 'أنا وأخي'],
  [/\bانا\s+واختي\b/g, 'أنا وأختي'],
  [/\bابطال\s+الكره\b/g, 'أبطال الكرة'],
  [/\bابطال\s+الكرة\b/g, 'أبطال الكرة'],
  [/\bاكاديمية\s+بطلي\b/g, 'أكاديمية بطلي']
];

function applyCommonArabicSpellingFixes(title) {
  let out = String(title || '').replace(/\s+/g, ' ').trim();
  if (!out) return '';
  for (const [pattern, replacement] of COMMON_ARABIC_SPELLING_FIXES) {
    out = out.replace(pattern, replacement);
  }
  return out.replace(/\s+/g, ' ').trim();
}

/**
 * Pure category / language / genre / container folder words.
 * If stripping years, punctuation, and these words leaves nothing meaningful,
 * the folder is a generic category container (e.g. "2025 عربي", "افلام عربي", "مسلسلات رمضان 2026")
 * and MUST NOT be sent as an online poster search query!
 */
const GENERIC_CATEGORY_TOKENS = new Set([
  // Arabic section / media / container words (normalized via normalizeArabicSearchText)
  'افلام', 'فيلم', 'فلم', 'مسلسلات', 'مسلسل', 'انمي', 'انميات', 'كرتون', 'كارتون',
  'رسوم', 'متحركه', 'برامج', 'برنامج', 'تلفزيونيه', 'تلفزيوني', 'تلفزيون',
  'وثائقي', 'وثائقيات', 'مسرحيات', 'مسرحيه', 'منوعات', 'مكتبه', 'قسم', 'اقسام',
  'مجلد', 'مجلدات', 'قائمه', 'مجموعه', 'سلسله', 'سلاسل', 'حلقات', 'حلقه',
  'موسم', 'الموسم', 'مواسم', 'جزء', 'الجزء', 'اجزاء', 'احدث', 'جديد', 'جديده',
  'الاضافات', 'اضافات', 'حصري', 'حصريات', 'مختارات', 'مختاره', 'مفضله', 'كامل', 'كامله',
  'زمان', 'قديم', 'قديمه', 'كلاسيك', 'كلاسيكي', 'كلاسيكيه', 'الكل', 'جميع', 'متنوع', 'متنوعه',
  // Arabic language / region / nationality / season qualifiers
  'عربي', 'عربيه', 'العربي', 'العربيه', 'اجنبي', 'اجنبيه', 'الاجنبي', 'الاجنبيه',
  'مصري', 'مصريه', 'هندي', 'هنديه', 'تركي', 'تركيه', 'كوري', 'كوريه', 'ياباني', 'يابانيه',
  'صيني', 'صينيه', 'خليجي', 'خليجيه', 'شامي', 'شاميه', 'سوري', 'سوريه', 'لبناني', 'لبنانيه',
  'اسيوي', 'اسيويه', 'اسباني', 'اسبانيه', 'فرنسي', 'فرنسيه', 'امريكي', 'امريكيه',
  'مدبلج', 'مدبلجه', 'مترجم', 'مترجمه', 'رمضان', 'العيد', 'سبيستون', 'سبستون',
  // Arabic genres
  'اكشن', 'كوميدي', 'كوميديا', 'دراما', 'رعب', 'خيال', 'علمي', 'مغامرات', 'مغامره',
  'رومانسي', 'رومانسيه', 'عائلي', 'عائليه', 'اطفال', 'الاطفال', 'تاريخي', 'تاريخيه',
  'جريمه', 'غموض', 'اثاره', 'تشويق', 'حربي', 'حرب', 'رياضي', 'رياضه', 'موسيقي', 'ديني', 'دينيه',
  // English category / container / language / genre words
  'movie', 'movies', 'film', 'films', 'series', 'tv', 'show', 'shows', 'tvshow', 'tvshows',
  'anime', 'animes', 'cartoon', 'cartoons', 'animation', 'animated', 'kids', 'family',
  'program', 'programs', 'documentary', 'documentaries', 'doc', 'docs', 'talk', 'reality',
  'arabic', 'arab', 'egyptian', 'english', 'foreign', 'hindi', 'bollywood', 'indian',
  'turkish', 'korean', 'kdrama', 'japanese', 'chinese', 'asian', 'spanish', 'french',
  'dubbed', 'subbed', 'sub', 'dub', 'hd', 'fhd', 'uhd', '4k', '1080p', '720p', '480p',
  'action', 'comedy', 'drama', 'horror', 'thriller', 'scifi', 'sci', 'fi', 'fantasy',
  'romance', 'crime', 'mystery', 'adventure', 'war', 'history', 'sport', 'sports',
  'new', 'latest', 'recent', 'trending', 'popular', 'top', 'best', 'classic', 'classics',
  'exclusive', 'featured', 'ramadan', 'all', 'misc', 'other', 'others', 'various',
  'folder', 'folders', 'category', 'categories', 'section', 'sections', 'collection', 'collections',
  'library', 'archive', 'season', 'part', 'vol', 'volume', 'cd', 'disc', 'extras', 'sample', 'samples',
  'and', 'the', 'of', 'in', 'for', 'و', 'في', 'من'
]);

/**
 * Detect whether a title/folder name is a generic category/container folder
 * (e.g. "2025 عربي", "افلام عربي", "مسلسلات رمضان 2026", "Arabic Movies", "قسم الأفلام")
 * rather than an actual movie/series/anime/program title.
 */
function isGenericCategoryFolderTitle(rawTitle, { sectionName = '', itemType = '' } = {}) {
  const original = String(rawTitle || '').trim();
  if (!original) return { isGeneric: true, reason: 'EMPTY_TITLE' };

  const norm = normalizeAliasKey(original);
  if (!norm) return { isGeneric: true, reason: 'EMPTY_TITLE' };

  // Pure year or numeric-only folder (e.g. "2025", "2024-2026", "01")
  if (/^(?:(?:19|20)\d{2}|\d{1,3})(?:\s+(?:(?:19|20)\d{2}|\d{1,3}))*$/.test(norm)) {
    return { isGeneric: true, reason: 'GENERIC_YEAR_OR_NUMBER_FOLDER' };
  }

  // Exact match to parent section name when item is a folder
  const normSec = normalizeAliasKey(sectionName);
  if (itemType === 'folder' && normSec && norm === normSec) {
    return { isGeneric: true, reason: 'SECTION_NAME_CONTAINER' };
  }

  // Check tokens after removing years and standalone small numbers (e.g. "1", "2")
  const tokens = norm.split(' ').filter(Boolean);
  const meaningful = tokens.filter((tok) => {
    if (/^(?:19|20)\d{2}$/.test(tok)) return false;
    if (/^\d{1,2}$/.test(tok)) return false;
    if (/^[سجحمس]\d{1,2}$/.test(tok) || /^s\d{1,2}(?:e\d{1,3})?$/.test(tok)) return false;
    if (GENERIC_CATEGORY_TOKENS.has(tok)) return false;
    // Also strip definite article "ال" for checking generic Arabic category words like "الافلام", "العربي", "المدبلجه"
    if (tok.startsWith('ال') && tok.length >= 4 && GENERIC_CATEGORY_TOKENS.has(tok.slice(2))) return false;
    return true;
  });

  if (meaningful.length === 0) {
    return { isGeneric: true, reason: 'GENERIC_CATEGORY_FOLDER' };
  }

  return { isGeneric: false, reason: 'OK' };
}

/**
 * Extensible dictionary of classic Arabic-dubbed anime, cartoons, TV series, and notable Arabic/international titles.
 * Each entry:
 *   keys: normalized Arabic titles / common variants
 *   canonicalArabic: clean Arabic title for display/fallback
 *   aliases: ordered canonical English / Romaji titles for TV, Anime, or Cinema APIs
 *   mediaHint: 'anime' | 'series' | 'movie' | 'program'
 *   year: optional original release year hint
 */
const BUILTIN_ARABIC_SERIES_ALIASES = [
  // Core classic Arabic-dubbed anime & cartoons
  {
    keys: ['النمر المقنع', 'نمر مقنع'],
    canonicalArabic: 'النمر المقنع',
    aliases: ['Tiger Mask', 'Tiger Mask W', 'Taiga Masuku'],
    mediaHint: 'anime',
    year: 1969
  },
  {
    keys: ['الليث الابيض', 'ليث ابيض', 'كيمبا الليث الابيض'],
    canonicalArabic: 'الليث الأبيض',
    aliases: ['Kimba the White Lion', 'Jungle Emperor Leo', 'Jungle Taitei'],
    mediaHint: 'anime',
    year: 1965
  },
  {
    keys: ['حكايات ان', 'حكايات آن', 'ان ذات الشعر الاحمر', 'آن ذات الشعر الأحمر', 'آن شيرلي'],
    canonicalArabic: 'حكايات آن',
    aliases: ['Anne of Green Gables', 'Akage no Anne', 'Anne with an E'],
    mediaHint: 'anime',
    year: 1979
  },
  {
    keys: ['الفتى النبيل', 'الفتي النبيل', 'ريمي الفتى النبيل', 'دروب ريمي', 'ريمي'],
    canonicalArabic: 'الفتى النبيل',
    aliases: ["Nobody's Boy: Remi", 'Ie Naki Ko', "Remi, Nobody's Girl", 'Rémi Sans Famille'],
    mediaHint: 'anime',
    year: 1977
  },
  {
    keys: ['القناع', 'مسلسل القناع', 'القناع الكرتوني'],
    canonicalArabic: 'القناع',
    aliases: ['The Mask: Animated Series', 'The Mask'],
    mediaHint: 'series',
    year: 1995
  },
  {
    keys: ['عدنان ولينا', 'مغامرات عدنان ولينا', 'فتى المستقبل كونان'],
    canonicalArabic: 'عدنان ولينا',
    aliases: ['Future Boy Conan', 'Mirai Shounen Conan'],
    mediaHint: 'anime',
    year: 1978
  },
  {
    keys: ['غريندايزر', 'جريندايزر', 'مغامرات الفضاء', 'مغامرات الفضاء غريندايزر'],
    canonicalArabic: 'غريندايزر',
    aliases: ['UFO Robot Grendizer', 'Grendizer'],
    mediaHint: 'anime',
    year: 1975
  },
  {
    keys: ['كابتن ماجد', 'الكابتن ماجد'],
    canonicalArabic: 'كابتن ماجد',
    aliases: ['Captain Tsubasa'],
    mediaHint: 'anime',
    year: 1983
  },
  {
    keys: ['المحقق كونان', 'كونان'],
    canonicalArabic: 'المحقق كونان',
    aliases: ['Detective Conan', 'Case Closed', 'Meitantei Conan'],
    mediaHint: 'anime',
    year: 1996
  },
  {
    keys: ['دراغون بول', 'دراجون بول'],
    canonicalArabic: 'دراغون بول',
    aliases: ['Dragon Ball', 'Dragon Ball Z'],
    mediaHint: 'anime',
    year: 1986
  },
  {
    keys: ['دراغون بول زد', 'دراجون بول زد', 'دراغون بول z'],
    canonicalArabic: 'دراغون بول زد',
    aliases: ['Dragon Ball Z'],
    mediaHint: 'anime',
    year: 1989
  },
  {
    keys: ['دراغون بول سوبر', 'دراجون بول سوبر'],
    canonicalArabic: 'دراغون بول سوبر',
    aliases: ['Dragon Ball Super'],
    mediaHint: 'anime',
    year: 2015
  },
  {
    keys: ['ون بيس'],
    canonicalArabic: 'ون بيس',
    aliases: ['One Piece'],
    mediaHint: 'anime',
    year: 1999
  },
  {
    keys: ['ناروتو'],
    canonicalArabic: 'ناروتو',
    aliases: ['Naruto'],
    mediaHint: 'anime',
    year: 2002
  },
  {
    keys: ['ناروتو شيبودن'],
    canonicalArabic: 'ناروتو شيبودن',
    aliases: ['Naruto: Shippuden', 'Naruto Shippuden'],
    mediaHint: 'anime',
    year: 2007
  },
  {
    keys: ['القناص', 'هنتر اكس هنتر'],
    canonicalArabic: 'القناص',
    aliases: ['Hunter x Hunter'],
    mediaHint: 'anime',
    year: 1999
  },
  {
    keys: ['ابطال الديجيتال', 'أبطال الديجيتال'],
    canonicalArabic: 'أبطال الديجيتال',
    aliases: ['Digimon Adventure', 'Digimon'],
    mediaHint: 'anime',
    year: 1999
  },
  {
    keys: ['بوكيمون'],
    canonicalArabic: 'بوكيمون',
    aliases: ['Pokemon', 'Pocket Monsters'],
    mediaHint: 'anime',
    year: 1997
  },
  {
    keys: ['سالي', 'الاميرة سالي', 'الأميرة سالي'],
    canonicalArabic: 'سالي',
    aliases: ['Princess Sarah', 'Shoukoujo Sara', 'A Little Princess Sara'],
    mediaHint: 'anime',
    year: 1985
  },
  {
    keys: ['هايدي', 'هايدي فتاة الالب'],
    canonicalArabic: 'هايدي',
    aliases: ['Heidi, Girl of the Alps', 'Alps no Shoujo Heidi'],
    mediaHint: 'anime',
    year: 1974
  },
  {
    keys: ['سندباد', 'مغامرات سندباد', 'السندباد'],
    canonicalArabic: 'مغامرات سندباد',
    aliases: ["Arabian Nights: Sinbad's Adventures", 'Arabian Night: Sindbad no Bouken'],
    mediaHint: 'anime',
    year: 1975
  },
  {
    keys: ['جزيرة الكنز', 'جزيره الكنز'],
    canonicalArabic: 'جزيرة الكنز',
    aliases: ['Treasure Island', 'Takarajima'],
    mediaHint: 'anime',
    year: 1978
  },
  {
    keys: ['ساسوكي', 'مغامرات ساسوكي'],
    canonicalArabic: 'ساسوكي',
    aliases: ['Manga Sarutobi Sasuke', 'Sasuke'],
    mediaHint: 'anime',
    year: 1979
  },
  {
    keys: ['بيل وسيباستيان', 'بيل وسباستيان'],
    canonicalArabic: 'بيل وسيباستيان',
    aliases: ['Belle and Sebastian', 'Meiken Jolie'],
    mediaHint: 'anime',
    year: 1981
  },
  {
    keys: ['عهد الاصدقاء', 'عهد الأصدقاء'],
    canonicalArabic: 'عهد الأصدقاء',
    aliases: ["Romeo's Blue Skies", 'Romeo no Aoi Sora'],
    mediaHint: 'anime',
    year: 1995
  },
  {
    keys: ['البؤساء', 'البوساء'],
    canonicalArabic: 'البؤساء',
    aliases: ['Les Miserables: Shoujo Cosette', 'Les Misérables: Shoujo Cosette'],
    mediaHint: 'anime',
    year: 2007
  },
  {
    keys: ['صاحب الظل الطويل'],
    canonicalArabic: 'صاحب الظل الطويل',
    aliases: ['Daddy Long Legs', 'Watashi no Ashinaga Ojisan'],
    mediaHint: 'anime',
    year: 1990
  },
  {
    keys: ['سنان', 'مغامرات سنان'],
    canonicalArabic: 'سنان',
    aliases: ['Don Chuck Monogatari', 'Don Chuck Story'],
    mediaHint: 'anime',
    year: 1975
  },
  {
    keys: ['مازنجر', 'مازنجر زد', 'مازينجر'],
    canonicalArabic: 'مازنجر زد',
    aliases: ['Mazinger Z'],
    mediaHint: 'anime',
    year: 1972
  },
  {
    keys: ['كابامارو', 'نينجا كابامارو', 'النينجا كابامارو'],
    canonicalArabic: 'نينجا كابامارو',
    aliases: ['Iga no Kabamaru', 'Ninja Boy Kabamaru'],
    mediaHint: 'anime',
    year: 1983
  },
  {
    keys: ['سانشيرو', 'جومارو', 'البطل الخماسي'],
    canonicalArabic: 'سانشيرو',
    aliases: ['Plawres Sanshiro', 'Puraresu Sanshiro'],
    mediaHint: 'anime',
    year: 1983
  },
  {
    keys: ['داي الشجاع', 'مغامرات داي'],
    canonicalArabic: 'داي الشجاع',
    aliases: ['Dragon Quest: The Adventure of Dai', 'Dragon Quest: Dai no Daibouken'],
    mediaHint: 'anime',
    year: 1991
  },
  {
    keys: ['سلام دانك'],
    canonicalArabic: 'سلام دانك',
    aliases: ['Slam Dunk'],
    mediaHint: 'anime',
    year: 1993
  },
  {
    keys: ['هزيم الرعد'],
    canonicalArabic: 'هزيم الرعد',
    aliases: ['Ginga Sengoku Gunyuuden Rai', 'Thunder Jet'],
    mediaHint: 'anime',
    year: 1994
  },
  {
    keys: ['اجنحة الكاندام', 'أجنحة الكاندام', 'اجنحه الكاندام'],
    canonicalArabic: 'أجنحة الكاندام',
    aliases: ['Mobile Suit Gundam Wing', 'Gundam Wing'],
    mediaHint: 'anime',
    year: 1995
  },
  {
    keys: ['السنافر'],
    canonicalArabic: 'السنافر',
    aliases: ['The Smurfs'],
    mediaHint: 'series',
    year: 1981
  },
  {
    keys: ['توم وجيري'],
    canonicalArabic: 'توم وجيري',
    aliases: ['Tom and Jerry', 'The Tom and Jerry Show'],
    mediaHint: 'series',
    year: 1940
  },
  {
    keys: ['توم سوير', 'مغامرات توم سوير'],
    canonicalArabic: 'مغامرات توم سوير',
    aliases: ['The Adventures of Tom Sawyer', 'Tom Sawyer no Bouken'],
    mediaHint: 'anime',
    year: 1980
  },
  {
    keys: ['فلونة', 'فلونه', 'مغامرات فلونة', 'مغامرات فلونه'],
    canonicalArabic: 'فلونة',
    aliases: ['The Swiss Family Robinson: Flone of the Mysterious Island', 'Kazoku Robinson Hyouryuuki: Fushigi na Shima no Flone'],
    mediaHint: 'anime',
    year: 1981
  },
  {
    keys: ['لوسي', 'حكايات لوسي', 'مغامرات لوسي'],
    canonicalArabic: 'لوسي',
    aliases: ['Lucy of the Southern Rainbow', 'Minami no Niji no Lucy'],
    mediaHint: 'anime',
    year: 1982
  },
  {
    keys: ['بوليانا', 'قصة بوليانا'],
    canonicalArabic: 'بوليانا',
    aliases: ['The Story of Pollyanna, Girl of Love', 'Ai Shoujo Pollyanna Monogatari'],
    mediaHint: 'anime',
    year: 1986
  },
  {
    keys: ['اسطورة زورو', 'أسطورة زورو', 'زورو'],
    canonicalArabic: 'أسطورة زورو',
    aliases: ['The Legend of Zorro', 'Kaiketsu Zorro'],
    mediaHint: 'anime',
    year: 1996
  },
  {
    keys: ['سابق ولاحق'],
    canonicalArabic: 'سابق ولاحق',
    aliases: ["Bakusou Kyoudai Let's & Go!!", "Let's & Go"],
    mediaHint: 'anime',
    year: 1996
  },
  {
    keys: ['بي بليد', 'بيبليد'],
    canonicalArabic: 'بي بليد',
    aliases: ['Beyblade', 'Bakuten Shoot Beyblade'],
    mediaHint: 'anime',
    year: 2001
  },
  {
    keys: ['يوغي يو', 'يو غي يو', 'يوغي'],
    canonicalArabic: 'يوغي يو',
    aliases: ['Yu-Gi-Oh!', 'Yu-Gi-Oh! Duel Monsters'],
    mediaHint: 'anime',
    year: 2000
  },
  {
    keys: ['سلاحف النينجا'],
    canonicalArabic: 'سلاحف النينجا',
    aliases: ['Teenage Mutant Ninja Turtles'],
    mediaHint: 'series',
    year: 1987
  },
  {
    keys: ['باتمان'],
    canonicalArabic: 'باتمان',
    aliases: ['Batman: The Animated Series'],
    mediaHint: 'series',
    year: 1992
  },
  {
    keys: ['تيمون وبومبا'],
    canonicalArabic: 'تيمون وبومبا',
    aliases: ['Timon & Pumbaa'],
    mediaHint: 'series',
    year: 1995
  },
  {
    keys: ['ماوكلي', 'ماوكلي فتى الادغال', 'ماوكلي فتى الأدغال'],
    canonicalArabic: 'ماوكلي',
    aliases: ['Jungle Book Shounen Mowgli', 'The Jungle Book'],
    mediaHint: 'anime',
    year: 1989
  },
  {
    keys: ['مغامرات نيلز', 'نيلز'],
    canonicalArabic: 'مغامرات نيلز',
    aliases: ['The Wonderful Adventures of Nils', 'Nils no Fushigi na Tabi'],
    mediaHint: 'anime',
    year: 1980
  },
  {
    keys: ['حكايات عالمية', 'حكايات عالميه'],
    canonicalArabic: 'حكايات عالمية',
    aliases: ['Manga Sekai Mukashi Banashi', 'Animated Classics of Japanese Literature'],
    mediaHint: 'anime',
    year: 1976
  },
  {
    keys: ['اليس في بلاد العجائب', 'أليس في بلاد العجائب'],
    canonicalArabic: 'أليس في بلاد العجائب',
    aliases: ['Fushigi no Kuni no Alice', 'Alice in Wonderland'],
    mediaHint: 'anime',
    year: 1983
  },
  {
    keys: ['الكابتن رابح', 'كابتن رابح'],
    canonicalArabic: 'الكابتن رابح',
    aliases: ['Moero! Top Striker', 'Top Striker'],
    mediaHint: 'anime',
    year: 1991
  },
  {
    keys: ['الرمية الملتهبة', 'الرميه الملتهبه'],
    canonicalArabic: 'الرمية الملتهبة',
    aliases: ['Honoo no Toukyuuji: Dodge Danpei', 'Dodge Danpei'],
    mediaHint: 'anime',
    year: 1991
  },
  {
    keys: ['مدرسة الكونغ فو', 'مدرسه الكونغ فو'],
    canonicalArabic: 'مدرسة الكونغ فو',
    aliases: ['Tekken Chinmi', 'Ironfist Chinmi'],
    mediaHint: 'anime',
    year: 1988
  },
  {
    keys: ['لحن الحياة', 'لحن الحياه'],
    canonicalArabic: 'لحن الحياة',
    aliases: ['Trapp Family Story', 'Trapp Ikka Monogatari'],
    mediaHint: 'anime',
    year: 1991
  },
  {
    keys: ['انا واخي', 'أنا وأخي'],
    canonicalArabic: 'أنا وأخي',
    aliases: ['Baby & Me', 'Aka-chan to Boku'],
    mediaHint: 'anime',
    year: 1996
  },
  {
    keys: ['انا واختي', 'أنا وأختي'],
    canonicalArabic: 'أنا وأختي',
    aliases: ['Mama is a 4th Grader', 'Mama wa Shougaku 4 Nensei'],
    mediaHint: 'anime',
    year: 1992
  },
  {
    keys: ['ابطال الكرة', 'أبطال الكرة', 'ابطال الكره'],
    canonicalArabic: 'أبطال الكرة',
    aliases: ['Inazuma Eleven'],
    mediaHint: 'anime',
    year: 2008
  },
  {
    keys: ['الماسة الزرقاء', 'الماسه الزرقاء'],
    canonicalArabic: 'الماسة الزرقاء',
    aliases: ['Nadia: The Secret of Blue Water', 'Fushigi no Umi no Nadia'],
    mediaHint: 'anime',
    year: 1990
  },
  {
    keys: ['الحديقة السرية', 'الحديقه السريه'],
    canonicalArabic: 'الحديقة السرية',
    aliases: ['Anime Himitsu no Hanazono', 'The Secret Garden'],
    mediaHint: 'anime',
    year: 1991
  },
  {
    keys: ['وادي الامان', 'وادي الأمان'],
    canonicalArabic: 'وادي الأمان',
    aliases: ['Tanoshii Moomin Ikka', 'Moomin'],
    mediaHint: 'anime',
    year: 1990
  },
  {
    keys: ['ماروكو الصغيرة', 'ماروكو الصغيره', 'ماروكو'],
    canonicalArabic: 'ماروكو الصغيرة',
    aliases: ['Chibi Maruko-chan'],
    mediaHint: 'anime',
    year: 1990
  },
  {
    keys: ['السيدة ملعقة', 'السيده ملعقه'],
    canonicalArabic: 'السيدة ملعقة',
    aliases: ['Spoon Oba-san', 'Mrs. Pepper Pot'],
    mediaHint: 'anime',
    year: 1983
  },
  {
    keys: ['بسيط', 'مغامرات بسيط'],
    canonicalArabic: 'بسيط',
    aliases: ['Ox Tales', 'Geragera Boes Monogatari'],
    mediaHint: 'anime',
    year: 1987
  },
  {
    keys: ['سميد'],
    canonicalArabic: 'سميد',
    aliases: ['Onegai! Samia-don'],
    mediaHint: 'anime',
    year: 1985
  },
  {
    keys: ['المحقق غادجيت', 'المحقق جادجيت'],
    canonicalArabic: 'المحقق غادجيت',
    aliases: ['Inspector Gadget'],
    mediaHint: 'series',
    year: 1983
  },
  {
    keys: ['النمر الوردي'],
    canonicalArabic: 'النمر الوردي',
    aliases: ['The Pink Panther Show', 'The Pink Panther'],
    mediaHint: 'series',
    year: 1969
  },
  {
    keys: ['بباي', 'باباي'],
    canonicalArabic: 'باباي',
    aliases: ['Popeye the Sailor'],
    mediaHint: 'series',
    year: 1960
  },
  {
    keys: ['سكوبي دو'],
    canonicalArabic: 'سكوبي دو',
    aliases: ['Scooby-Doo, Where Are You!', 'Scooby-Doo'],
    mediaHint: 'series',
    year: 1969
  },
  {
    keys: ['سبونج بوب'],
    canonicalArabic: 'سبونج بوب',
    aliases: ['SpongeBob SquarePants'],
    mediaHint: 'series',
    year: 1999
  },
  {
    keys: ['بن تن'],
    canonicalArabic: 'بن تن',
    aliases: ['Ben 10'],
    mediaHint: 'series',
    year: 2005
  },
  {
    keys: ['غامبول', 'عالم غامبول المدهش'],
    canonicalArabic: 'عالم غامبول المدهش',
    aliases: ['The Amazing World of Gumball'],
    mediaHint: 'series',
    year: 2011
  },
  {
    keys: ['هجوم العمالقة', 'هجوم العمالقه'],
    canonicalArabic: 'هجوم العمالقة',
    aliases: ['Attack on Titan', 'Shingeki no Kyojin'],
    mediaHint: 'anime',
    year: 2013
  },
  {
    keys: ['قاتل الشياطين'],
    canonicalArabic: 'قاتل الشياطين',
    aliases: ['Demon Slayer: Kimetsu no Yaiba', 'Kimetsu no Yaiba'],
    mediaHint: 'anime',
    year: 2019
  },
  {
    keys: ['مذكرة الموت', 'مذكره الموت'],
    canonicalArabic: 'مذكرة الموت',
    aliases: ['Death Note'],
    mediaHint: 'anime',
    year: 2006
  },
  {
    keys: ['بليتش'],
    canonicalArabic: 'بليتش',
    aliases: ['Bleach'],
    mediaHint: 'anime',
    year: 2004
  },
  {
    keys: ['اكاديمية بطلي', 'أكاديمية بطلي'],
    canonicalArabic: 'أكاديمية بطلي',
    aliases: ['My Hero Academia', 'Boku no Hero Academia'],
    mediaHint: 'anime',
    year: 2016
  },
  {
    keys: ['جوجوتسو كايسن'],
    canonicalArabic: 'جوجوتسو كايسن',
    aliases: ['Jujutsu Kaisen'],
    mediaHint: 'anime',
    year: 2020
  },
  {
    keys: ['سولو ليفلينج', 'سولو ليفيلينج'],
    canonicalArabic: 'سولو ليفلينج',
    aliases: ['Solo Leveling', 'Ore dake Level Up na Ken'],
    mediaHint: 'anime',
    year: 2024
  },
  {
    keys: ['فول ميتال الكميست', 'الكيميائي المعدني الكامل'],
    canonicalArabic: 'الكيميائي المعدني الكامل',
    aliases: ['Fullmetal Alchemist: Brotherhood', 'Fullmetal Alchemist'],
    mediaHint: 'anime',
    year: 2009
  },
  // Notable Arabic & International Cinema aliases (helping Arabic movie queries resolve international titles when Arabic API misses)
  {
    keys: ['الفيل الازرق', 'الفيل الأزرق'],
    canonicalArabic: 'الفيل الأزرق',
    aliases: ['The Blue Elephant', 'El Feel El Azraq'],
    mediaHint: 'movie',
    year: 2014
  },
  {
    keys: ['ولاد رزق', 'اولاد رزق'],
    canonicalArabic: 'ولاد رزق',
    aliases: ['Sons of Rizk', 'Welad Rizk'],
    mediaHint: 'movie',
    year: 2015
  },
  {
    keys: ['العارف'],
    canonicalArabic: 'العارف',
    aliases: ['El Aref', 'The Knower'],
    mediaHint: 'movie',
    year: 2021
  },
  {
    keys: ['كيرة والجن', 'كيره والجن'],
    canonicalArabic: 'كيرة والجن',
    aliases: ['Kira & El Gin', 'Kira and El Gin'],
    mediaHint: 'movie',
    year: 2022
  },
  {
    keys: ['بيت الروبي'],
    canonicalArabic: 'بيت الروبي',
    aliases: ['Beit El Ruby', 'The Ruby House'],
    mediaHint: 'movie',
    year: 2023
  },
  {
    keys: ['الممر'],
    canonicalArabic: 'الممر',
    aliases: ['The Passage', 'El Mamar'],
    mediaHint: 'movie',
    year: 2019
  },
  {
    keys: ['تراب الماس'],
    canonicalArabic: 'تراب الماس',
    aliases: ['Diamond Dust', 'Torab El Mas'],
    mediaHint: 'movie',
    year: 2018
  },
  {
    keys: ['الاختيار', 'الاختيار'],
    canonicalArabic: 'الاختيار',
    aliases: ['The Choice', 'Al Ekhteyar'],
    mediaHint: 'series',
    year: 2020
  },
  {
    keys: ['الحشاشين'],
    canonicalArabic: 'الحشاشين',
    aliases: ['The Assassins', 'Al-Hashashin'],
    mediaHint: 'series',
    year: 2024
  },
  {
    keys: ['قيامة ارطغرل', 'قيامه ارطغرل', 'ارطغرل'],
    canonicalArabic: 'قيامة أرطغرل',
    aliases: ['Dirilis: Ertugrul', 'Resurrection: Ertugrul'],
    mediaHint: 'series',
    year: 2014
  },
  {
    keys: ['المؤسس عثمان', 'قيامة عثمان', 'عثمان'],
    canonicalArabic: 'المؤسس عثمان',
    aliases: ['Kurulus: Osman', 'The Ottoman'],
    mediaHint: 'series',
    year: 2019
  },
  {
    keys: ['باب الحارة', 'باب الحاره'],
    canonicalArabic: 'باب الحارة',
    aliases: ['Bab Al-Hara', 'The Neighborhood Gate'],
    mediaHint: 'series',
    year: 2006
  },
  {
    keys: ['خواطر'],
    canonicalArabic: 'خواطر',
    aliases: ['Khawater'],
    mediaHint: 'program',
    year: 2005
  },
  {
    keys: ['سين'],
    canonicalArabic: 'سين',
    aliases: ['Seen'],
    mediaHint: 'program',
    year: 2021
  },
  {
    keys: ['رامز جلال', 'رامز'],
    canonicalArabic: 'رامز',
    aliases: ['Ramez'],
    mediaHint: 'program',
    year: null
  }
];

const BUILTIN_INDEX = new Map();
for (const entry of BUILTIN_ARABIC_SERIES_ALIASES) {
  for (const k of entry.keys) {
    const norm = normalizeAliasKey(k);
    if (norm) BUILTIN_INDEX.set(norm, entry);
  }
}

let cachedCustomFilePath = '';
let cachedCustomFileMtime = 0;
let cachedCustomEntries = new Map();

let cachedSynonymsPath = '';
let cachedSynonymsMtime = 0;
let cachedSynonymGroups = [];

function normalizeCustomEntry(key, val) {
  const normKey = normalizeAliasKey(key);
  if (!normKey) return null;
  if (typeof val === 'string') {
    const t = val.trim();
    if (!t) return null;
    return {
      key: normKey,
      entry: {
        keys: [key],
        canonicalArabic: key,
        aliases: [t],
        mediaHint: '',
        year: null
      }
    };
  }
  if (Array.isArray(val)) {
    const list = val.map((x) => String(x || '').trim()).filter(Boolean);
    if (!list.length) return null;
    return {
      key: normKey,
      entry: {
        keys: [key],
        canonicalArabic: key,
        aliases: list,
        mediaHint: '',
        year: null
      }
    };
  }
  if (val && typeof val === 'object') {
    const aliases = Array.isArray(val.aliases)
      ? val.aliases.map((x) => String(x || '').trim()).filter(Boolean)
      : (typeof val.alias === 'string' && val.alias.trim() ? [val.alias.trim()] : []);
    if (!aliases.length) return null;
    const hint = ['anime', 'series', 'movie', 'program'].includes(val.mediaHint) ? val.mediaHint : '';
    return {
      key: normKey,
      entry: {
        keys: [key],
        canonicalArabic: String(val.canonicalArabic || key).trim(),
        aliases,
        mediaHint: hint,
        year: Number.isInteger(val.year) ? val.year : null
      }
    };
  }
  return null;
}

function loadCustomAliasesFromFile(aliasFilePath) {
  const target = aliasFilePath || path.resolve(__dirname, '..', 'config', 'poster-aliases.json');
  try {
    if (!fs.existsSync(target)) {
      if (cachedCustomFilePath === target) {
        cachedCustomEntries = new Map();
        cachedCustomFileMtime = 0;
      }
      return cachedCustomEntries;
    }
    const st = fs.statSync(target);
    if (cachedCustomFilePath === target && cachedCustomFileMtime === st.mtimeMs) {
      return cachedCustomEntries;
    }
    const raw = JSON.parse(fs.readFileSync(target, 'utf8'));
    const nextMap = new Map();
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      for (const [k, v] of Object.entries(raw)) {
        const parsed = normalizeCustomEntry(k, v);
        if (parsed) nextMap.set(parsed.key, parsed.entry);
      }
    }
    cachedCustomFilePath = target;
    cachedCustomFileMtime = st.mtimeMs;
    cachedCustomEntries = nextMap;
    return nextMap;
  } catch (_e) {
    return new Map();
  }
}

/**
 * Load shared search-synonyms.json groups so alternate English/Arabic titles
 * configured for Smart Search automatically enrich Poster Auto-Fetch too!
 */
function loadSharedSearchSynonymGroups(synonymsFilePath) {
  const target = synonymsFilePath || path.resolve(__dirname, '..', 'config', 'search-synonyms.json');
  try {
    if (!fs.existsSync(target)) {
      if (cachedSynonymsPath === target) {
        cachedSynonymGroups = [];
        cachedSynonymsMtime = 0;
      }
      return cachedSynonymGroups;
    }
    const st = fs.statSync(target);
    if (cachedSynonymsPath === target && cachedSynonymsMtime === st.mtimeMs) {
      return cachedSynonymGroups;
    }
    const raw = JSON.parse(fs.readFileSync(target, 'utf8'));
    const groups = Array.isArray(raw?.groups) ? raw.groups : [];
    cachedSynonymsPath = target;
    cachedSynonymsMtime = st.mtimeMs;
    cachedSynonymGroups = groups.filter((g) => Array.isArray(g) && g.length >= 2);
    return cachedSynonymGroups;
  } catch (_e) {
    return [];
  }
}

function lookupSharedSynonyms(normTitle, opts = {}) {
  const groups = loadSharedSearchSynonymGroups(opts.synonymsFilePath);
  if (!normTitle || !groups.length) return [];
  const out = [];
  const seen = new Set([normTitle]);
  for (const grp of groups) {
    const normalizedItems = grp.map((item) => ({
      raw: String(item || '').trim(),
      norm: normalizeAliasKey(item)
    })).filter((x) => x.norm);
    if (normalizedItems.some((x) => x.norm === normTitle)) {
      // Prefer Latin/international titles first, then other distinct Arabic variants
      const ordered = [
        ...normalizedItems.filter((x) => /[a-zA-Z]{2,}/.test(x.raw)),
        ...normalizedItems.filter((x) => !/[a-zA-Z]{2,}/.test(x.raw))
      ];
      for (const cand of ordered) {
        if (!seen.has(cand.norm)) {
          seen.add(cand.norm);
          out.push(cand.raw);
        }
      }
    }
  }
  return out.slice(0, 4);
}

/**
 * Resolve Arabic/multilingual title to canonical English/international/Romaji aliases
 * across ALL content types (Movies, Series, Anime, TV Programs).
 * Combines:
 *   1) Per-item DB altTitles (when provided)
 *   2) Caller customAliases & optional config/poster-aliases.json
 *   3) Built-in Arabic classic dubbed series/anime & cinema dictionary
 *   4) Shared Smart Search config/search-synonyms.json groups
 */
function lookupArabicSeriesAliases(rawTitle, opts = {}) {
  const norm = normalizeAliasKey(rawTitle);
  const mergedAliases = [];
  const seenAliasNorms = new Set(norm ? [norm] : []);
  const pushAlias = (val) => {
    const t = String(val || '').replace(/\s+/g, ' ').trim();
    if (t.length < 2) return;
    const k = normalizeAliasKey(t);
    if (!k || seenAliasNorms.has(k)) return;
    seenAliasNorms.add(k);
    mergedAliases.push(t);
  };

  let matched = false;
  let canonicalArabic = '';
  let mediaHint = '';
  let year = null;

  // 0) Per-item altTitles from DB (highest precision for any language!)
  if (Array.isArray(opts.altTitles)) {
    for (const alt of opts.altTitles) {
      pushAlias(alt);
    }
    if (mergedAliases.length > 0) matched = true;
  }

  if (norm) {
    // 1) Caller-provided custom aliases
    if (opts.customAliases && typeof opts.customAliases === 'object') {
      for (const [k, v] of Object.entries(opts.customAliases)) {
        const parsed = normalizeCustomEntry(k, v);
        if (parsed && parsed.key === norm) {
          matched = true;
          canonicalArabic = canonicalArabic || parsed.entry.canonicalArabic;
          mediaHint = mediaHint || parsed.entry.mediaHint;
          year = year || parsed.entry.year;
          parsed.entry.aliases.forEach(pushAlias);
        }
      }
    }

    // 2) Optional external config/poster-aliases.json
    const fileMap = loadCustomAliasesFromFile(opts.aliasFilePath);
    if (fileMap.has(norm)) {
      const found = fileMap.get(norm);
      matched = true;
      canonicalArabic = canonicalArabic || found.canonicalArabic;
      mediaHint = mediaHint || found.mediaHint;
      year = year || found.year;
      found.aliases.forEach(pushAlias);
    }

    // 3) Built-in dictionary (exact match, then safe multi-word prefix match)
    let builtinFound = BUILTIN_INDEX.get(norm) || null;
    if (!builtinFound) {
      let bestLen = 0;
      for (const [key, entry] of BUILTIN_INDEX.entries()) {
        if (key.length < 7 || !key.includes(' ')) continue;
        if (norm.startsWith(`${key} `) && key.length > bestLen) {
          builtinFound = entry;
          bestLen = key.length;
        }
      }
    }
    if (builtinFound) {
      matched = true;
      canonicalArabic = canonicalArabic || builtinFound.canonicalArabic;
      mediaHint = mediaHint || builtinFound.mediaHint;
      year = year || builtinFound.year;
      builtinFound.aliases.forEach(pushAlias);
    }

    // 4) Shared Smart Search synonyms (config/search-synonyms.json)
    const synList = lookupSharedSynonyms(norm, opts);
    if (synList.length > 0) {
      matched = true;
      synList.forEach(pushAlias);
    }
  }

  return {
    matched: matched && mergedAliases.length > 0,
    canonicalArabic,
    aliases: mergedAliases.slice(0, 6),
    mediaHint,
    year: year || null
  };
}

module.exports = {
  normalizeAliasKey,
  applyCommonArabicSpellingFixes,
  isGenericCategoryFolderTitle,
  lookupArabicSeriesAliases,
  GENERIC_CATEGORY_TOKENS,
  BUILTIN_ARABIC_SERIES_ALIASES
};
