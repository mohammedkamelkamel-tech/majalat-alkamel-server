'use strict';

const fs = require('fs');
const path = require('path');

/**
 * Normalize Arabic/Latin title into a compact canonical lookup key:
 * - Unifies Alef/Hamza variants (أ/إ/آ -> ا), Teh Marbuta (ة -> ه), Alef Maksura (ى -> ي)
 * - Strips Arabic diacritics, tatweel, and punctuation
 */
function normalizeAliasKey(raw) {
  return String(raw || '')
    .toLowerCase()
    .replace(/[\u064B-\u065F\u0670\u0640]/g, '')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/[^\u0600-\u06FFa-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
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
 * Extensible dictionary of classic Arabic-dubbed anime, cartoons, and TV series.
 * Each entry:
 *   keys: normalized Arabic titles / common variants
 *   canonicalArabic: clean Arabic title for display/fallback
 *   aliases: ordered canonical English / Romaji titles for TV & Anime APIs (TMDB TV, AniList, Jikan, TVMaze)
 *   mediaHint: 'anime' | 'series'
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
    aliases: ["Nobody's Boy: Remi", 'Ie Naki Ko', 'Remi, Nobody\'s Girl', 'Rémi Sans Famille'],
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
        mediaHint: 'series',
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
        mediaHint: 'series',
        year: null
      }
    };
  }
  if (val && typeof val === 'object') {
    const aliases = Array.isArray(val.aliases)
      ? val.aliases.map((x) => String(x || '').trim()).filter(Boolean)
      : (typeof val.alias === 'string' && val.alias.trim() ? [val.alias.trim()] : []);
    if (!aliases.length) return null;
    return {
      key: normKey,
      entry: {
        keys: [key],
        canonicalArabic: String(val.canonicalArabic || key).trim(),
        aliases,
        mediaHint: val.mediaHint === 'anime' ? 'anime' : 'series',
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
 * Resolve Arabic classic series/anime title to canonical English/Romaji aliases.
 * Supports optional runtime `customAliases` map and optional `config/poster-aliases.json`.
 */
function lookupArabicSeriesAliases(rawTitle, opts = {}) {
  const norm = normalizeAliasKey(rawTitle);
  if (!norm) {
    return { matched: false, canonicalArabic: '', aliases: [], mediaHint: '', year: null };
  }

  // 1) Check caller-provided custom aliases first (highest priority)
  if (opts.customAliases && typeof opts.customAliases === 'object') {
    for (const [k, v] of Object.entries(opts.customAliases)) {
      const parsed = normalizeCustomEntry(k, v);
      if (parsed && parsed.key === norm) {
        return {
          matched: true,
          canonicalArabic: parsed.entry.canonicalArabic,
          aliases: [...parsed.entry.aliases],
          mediaHint: parsed.entry.mediaHint,
          year: parsed.entry.year || null
        };
      }
    }
  }

  // 2) Check optional external config/poster-aliases.json
  const fileMap = loadCustomAliasesFromFile(opts.aliasFilePath);
  if (fileMap.has(norm)) {
    const found = fileMap.get(norm);
    return {
      matched: true,
      canonicalArabic: found.canonicalArabic,
      aliases: [...found.aliases],
      mediaHint: found.mediaHint,
      year: found.year || null
    };
  }

  // 3) Check built-in classic Arabic dubbed series/anime dictionary (exact normalized match)
  if (BUILTIN_INDEX.has(norm)) {
    const found = BUILTIN_INDEX.get(norm);
    return {
      matched: true,
      canonicalArabic: found.canonicalArabic,
      aliases: [...found.aliases],
      mediaHint: found.mediaHint,
      year: found.year || null
    };
  }

  // 4) Safe prefix match ONLY when the title starts with a multi-word alias key (>= 2 words and >= 7 chars)
  //    e.g. "النمر المقنع الجديد" -> "النمر المقنع"
  let bestPrefix = null;
  let bestLen = 0;
  for (const [key, entry] of BUILTIN_INDEX.entries()) {
    if (key.length < 7 || !key.includes(' ')) continue;
    if (norm.startsWith(`${key} `) && key.length > bestLen) {
      bestPrefix = entry;
      bestLen = key.length;
    }
  }
  if (bestPrefix) {
    return {
      matched: true,
      canonicalArabic: bestPrefix.canonicalArabic,
      aliases: [...bestPrefix.aliases],
      mediaHint: bestPrefix.mediaHint,
      year: bestPrefix.year || null
    };
  }

  return { matched: false, canonicalArabic: '', aliases: [], mediaHint: '', year: null };
}

module.exports = {
  normalizeAliasKey,
  applyCommonArabicSpellingFixes,
  lookupArabicSeriesAliases,
  BUILTIN_ARABIC_SERIES_ALIASES
};
