'use strict';

/**
 * Alkamel Smart Search Engine (100% Offline, Zero External Dependencies)
 *
 * Capabilities:
 * 1. Deep Arabic Normalization:
 *    - Removes Tashkeel (diacritics) and Tatweel (ـ)
 *    - Unifies Alef/Hamza (أ إ آ ٱ -> ا), (ى -> ي), (ة -> ه), (ؤ -> و), (ئ -> ي)
 *    - Unifies Persian/regional variants (گ/ک -> ك, پ -> ب, چ -> ج, ڤ -> ف, ژ -> ز, ی -> ي)
 *    - Unifies Arabic-Indic & Extended Arabic-Indic numerals (٠-٩ / ۰-۹ -> 0-9)
 * 2. Dual Representation (Spaced + Compact):
 *    - Compares both tokenized spaced text AND compacted space/punctuation-free text
 *      ("أحمد وأحمد" == "احمدواحمد", "بن تن" == "بنتن", "Spider-Man" == "spiderman")
 * 3. Bidirectional Transliteration & Phonetic Mapping:
 *    - Extensible JSON dictionary (config/search-synonyms.json) + optional per-item altTitles/aliases
 *    - Automatic English <-> Arabic syllable/letter phonetic transliteration & consonant-skeleton matching
 *      ("ben 10" <-> "بن تن"/"بنتن"/"بينتن", "black clover" <-> "بلاك كلوفر"/"بلاك اوفر")
 * 4. Fuzzy Matching & Typo Tolerance:
 *    - Bounded Levenshtein similarity + Bigram/Trigram Dice coefficient + Token overlap + Phonetic similarity
 *    - Ranked relevance scoring with clear fuzzy fallback hint metadata
 */

const fs = require('fs');
const path = require('path');

const ARABIC_DIACRITICS_RE = /[\u0610-\u061A\u064B-\u065F\u0670\u06D6-\u06ED]/g;
const ARABIC_INDIC_DIGITS = {
  '٠': '0', '١': '1', '٢': '2', '٣': '3', '٤': '4',
  '٥': '5', '٦': '6', '٧': '7', '٨': '8', '٩': '9',
  '۰': '0', '۱': '1', '۲': '2', '۳': '3', '۴': '4',
  '۵': '5', '۶': '6', '۷': '7', '۸': '8', '۹': '9'
};
const ARABIC_INDIC_RE = /[٠-٩۰-۹]/g;

const ARABIC_CHAR_RE = /[\u0600-\u06FF]/;
const LATIN_CHAR_RE = /[a-z]/i;
const AR_STRIP_PREFIXES = ['وال', 'بال', 'كال', 'فال', 'لل', 'ال'];

const BUILTIN_FALLBACK_SYNONYMS = {
  groups: [
    ['black clover', 'بلاك كلوفر', 'بلاك اوفر', 'بلاك كلوفير', 'البرسيم الاسود'],
    ['ben 10', 'ben ten', 'بن تن', 'بنتن', 'بين تن', 'بينتن', 'بن 10'],
    ['one piece', 'ون بيس', 'وان بيس', 'القطعه الواحده'],
    ['attack on titan', 'اتاك اون تايتن', 'اتاك اون تيتان', 'هجوم العمالقه'],
    ['naruto', 'ناروتو', 'ناروتو شيبودن'],
    ['spider-man', 'spiderman', 'spider man', 'سبايدر مان', 'سبايدرمان', 'الرجل العنكبوت']
  ],
  wordMap: {
    '10': ['ten', 'تن', 'تين'],
    '1': ['one', 'ون', 'وان'],
    '2': ['two', 'تو'],
    '3': ['three', 'ثري']
  }
};

function normalizeArabicDigits(input) {
  return String(input || '').replace(ARABIC_INDIC_RE, (ch) => ARABIC_INDIC_DIGITS[ch] || ch);
}

/**
 * Full Arabic & Latin text normalization (spaced form).
 */
function normalizeArabicSearchText(input) {
  let s = normalizeArabicDigits(String(input || '').normalize('NFC')).toLowerCase();
  s = s.replace(ARABIC_DIACRITICS_RE, '');
  s = s.replace(/\u0640/g, ''); // Tatweel (ـ)
  s = s.replace(/[أإآٱ]/g, 'ا');
  s = s.replace(/[ةۀ]/g, 'ه');
  s = s.replace(/[ىی]/g, 'ي');
  s = s.replace(/ؤ/g, 'و');
  s = s.replace(/ئ/g, 'ي');
  // Regional / Persian letter normalization
  s = s.replace(/[گک]/g, 'ك');
  s = s.replace(/پ/g, 'ب');
  s = s.replace(/چ/g, 'ج');
  s = s.replace(/ڤ/g, 'ف');
  s = s.replace(/ژ/g, 'ز');
  // Normalize separators & punctuation into single spaces
  s = s.replace(/[._\-/\\|()[\]{}«»"':;,!?+*~^`@#$%&=<>\n\r\t]+/g, ' ');
  s = s.replace(/\s{2,}/g, ' ').trim();
  return s;
}

/**
 * Compact representation with all spaces, hyphens, and punctuation removed.
 * "أحمد وأحمد" -> "احمدواحمد", "بن تن" -> "بنتن", "Spider-Man" -> "spiderman"
 */
function toCompactSearchText(input) {
  const norm = normalizeArabicSearchText(input);
  return norm.replace(/\s+/g, '');
}

const SMART_SEARCH_MEDIA_NOISE_RE = new RegExp(
  '(?:^|\\s)(?:' +
    [
      '2160p', '1080p', '720p', '480p', '360p', '4k', '8k', 'uhd', 'fhd', 'hd', 'sd',
      'web\\s*dl', 'webdl', 'web\\s*rip', 'webrip', 'blu\\s*ray', 'bluray', 'brrip', 'bdrip',
      'hdrip', 'hdtv', 'dvdrip', 'hdcam', 'camrip', 'x264', 'x265', 'hevc', 'h264', 'h265',
      'season\\s*\\d{1,2}', 'part\\s*\\d{1,2}', 's\\d{1,2}e\\d{1,3}', 's\\d{1,2}',
      'مترجم(?:ه)?', 'مدبلج(?:ه)?', 'كامل(?:ه)?', 'بالعربي(?:ه)?', 'اون\\s*لاين', 'اونلاين',
      'الموسم\\s*(?:الاول|الثاني|الثالث|الرابع|الخامس|السادس|السابع|الثامن|التاسع|العاشر|\\d{1,2})',
      'موسم\\s*(?:الاول|الثاني|الثالث|الرابع|الخامس|السادس|السابع|الثامن|التاسع|العاشر|\\d{1,2})',
      'الجزء\\s*(?:الاول|الثاني|الثالث|الرابع|الخامس|السادس|السابع|الثامن|التاسع|العاشر|\\d{1,2})',
      'جزء\\s*(?:الاول|الثاني|الثالث|الرابع|الخامس|السادس|السابع|الثامن|التاسع|العاشر|\\d{1,2})',
      'ج\\s*\\d{1,2}', 'م\\s*\\d{1,2}'
    ].join('|') +
    ')(?=$|\\s)',
  'gi'
);
const SMART_SEARCH_LEADING_MEDIA_RE = /^(?:فيلم|فلم|افلام|مسلسل|مسلسلات|انمي|كرتون|كارتون|برنامج|برامج|movie|film|series|anime)\s+/i;
const SMART_SEARCH_QUALIFIER_RE = /(?:^|\s)(?:عربي(?:ه)?|اجنبي(?:ه)?|مصري(?:ه)?|هندي(?:ه)?|تركي(?:ه)?|كوري(?:ه)?|رمضان)(?=$|\s)/gi;

/**
 * Strip noisy release/media qualifiers ("فيلم", "مسلسل", "عربي", "مدبلج", "الجزء X", "جX", "Season X", "HD", "WEB-DL")
 * safely ONLY when at least 2 meaningful characters remain.
 */
function stripMediaNoiseForSearch(input) {
  const base = normalizeArabicSearchText(input);
  if (!base) return '';
  let s = base.replace(SMART_SEARCH_MEDIA_NOISE_RE, ' ').replace(/\s{2,}/g, ' ').trim();
  const withoutLead = s.replace(SMART_SEARCH_LEADING_MEDIA_RE, '').trim();
  if (withoutLead.length >= 2) s = withoutLead;
  const withoutYear = s.replace(/(?:^|\s)(?:19\d{2}|20\d{2})(?=$|\s)/g, ' ').replace(/\s{2,}/g, ' ').trim();
  if (withoutYear.length >= 2) s = withoutYear;
  const withoutQual = s.replace(SMART_SEARCH_QUALIFIER_RE, ' ').replace(/\s{2,}/g, ' ').trim();
  if (withoutQual.length >= 2) s = withoutQual;
  return s.length >= 2 ? s : base;
}

/**
 * Tokenize normalized text + include Arabic definite-article/preposition stems.
 */
function tokenizeNormalizedText(normText) {
  if (!normText) return [];
  const raw = String(normText).split(' ');
  const out = [];
  const seen = new Set();
  for (const t of raw) {
    const tok = t.trim();
    if (!tok || tok.length > 48) continue;
    // Allow 1-char digits or >=2 char tokens (keep single digits like '10' -> len 2, '2' in 'ben 2')
    if (tok.length < 2 && !/^\d$/.test(tok)) continue;
    if (!seen.has(tok)) {
      seen.add(tok);
      out.push(tok);
    }
    for (const pfx of AR_STRIP_PREFIXES) {
      if (tok.startsWith(pfx) && tok.length >= pfx.length + 2) {
        const stem = tok.slice(pfx.length);
        if (stem.length >= 2 && !seen.has(stem)) {
          seen.add(stem);
          out.push(stem);
        }
        break;
      }
    }
  }
  return out;
}

/**
 * Expand small standalone or trailing numbers into English words for phonetic alignment:
 * e.g. "ben 10" -> "ben ten", "ben10" -> "ben ten", "part 2" -> "part two"
 */
const NUM_TO_EN_WORD = {
  '0': 'zero',
  '1': 'one',
  '2': 'two',
  '3': 'three',
  '4': 'four',
  '5': 'five',
  '6': 'six',
  '7': 'seven',
  '8': 'eight',
  '9': 'nine',
  '10': 'ten'
};

function expandNumbersForPhonetics(normText) {
  if (!normText) return '';
  // Split letter-digit boundaries like "ben10" -> "ben 10"
  const separated = String(normText)
    .replace(/([a-z\u0621-\u064a])(\d+)/g, '$1 $2')
    .replace(/(\d+)([a-z\u0621-\u064a])/g, '$1 $2');
  return separated
    .split(/\s+/)
    .map((tok) => (NUM_TO_EN_WORD[tok] ? NUM_TO_EN_WORD[tok] : tok))
    .join(' ');
}

/**
 * Automatic English -> Arabic syllable & letter transliteration.
 * Examples:
 *  "black clover" -> "بلاك كلوفر"
 *  "ben 10"       -> "بين تين"
 *  "spider man"   -> "سبايدر مان"
 *  "naruto"       -> "ناروتو"
 */
function transliterateEnglishToArabic(input) {
  const norm = expandNumbersForPhonetics(normalizeArabicSearchText(input));
  if (!norm || !LATIN_CHAR_RE.test(norm)) return norm;

  const words = norm.split(' ');
  const outWords = words.map((w) => {
    if (!LATIN_CHAR_RE.test(w)) return w;
    let s = w;
    // Common English multi-letter endings & digraphs
    s = s.replace(/tion\b/g, 'شن');
    s = s.replace(/sion\b/g, 'جن');
    s = s.replace(/ight/g, 'ايت');
    s = s.replace(/ough/g, 'و');
    s = s.replace(/sch/g, 'ش');
    s = s.replace(/sh/g, 'ش');
    s = s.replace(/ch/g, 'تش');
    s = s.replace(/th/g, 'ث');
    s = s.replace(/ph/g, 'ف');
    s = s.replace(/gh/g, 'غ');
    s = s.replace(/kh/g, 'خ');
    s = s.replace(/ck/g, 'ك');
    s = s.replace(/qu/g, 'كو');
    s = s.replace(/wh/g, 'و');
    s = s.replace(/wr/g, 'ر');
    s = s.replace(/kn/g, 'ن');
    s = s.replace(/ee|ea/g, 'ي');
    s = s.replace(/oo|ou/g, 'و');
    s = s.replace(/ai|ay/g, 'اي');
    s = s.replace(/au|aw/g, 'و');
    s = s.replace(/ce|ci|cy/g, (m) => `س${m[1] === 'y' ? 'ي' : m[1]}`);
    // Remove silent final 'e' on longer words (e.g. "piece" -> "بيس", "one" -> "ون")
    if (s.length >= 3 && s.endsWith('e') && !s.endsWith('ee')) {
      s = s.slice(0, -1);
    }
    // Single-letter phonetic mapping
    let res = '';
    for (let i = 0; i < s.length; i += 1) {
      const ch = s[i];
      switch (ch) {
        case 'a': res += 'ا'; break;
        case 'b': res += 'ب'; break;
        case 'c': res += 'ك'; break;
        case 'd': res += 'د'; break;
        case 'e': res += 'ي'; break;
        case 'f': res += 'ف'; break;
        case 'g': res += 'ج'; break;
        case 'h': res += 'ه'; break;
        case 'i': res += 'ي'; break;
        case 'j': res += 'ج'; break;
        case 'k': res += 'ك'; break;
        case 'l': res += 'ل'; break;
        case 'm': res += 'م'; break;
        case 'n': res += 'ن'; break;
        case 'o': res += 'و'; break;
        case 'p': res += 'ب'; break;
        case 'q': res += 'ك'; break;
        case 'r': res += 'ر'; break;
        case 's': res += 'س'; break;
        case 't': res += 'ت'; break;
        case 'u': res += 'و'; break;
        case 'v': res += 'ف'; break;
        case 'w': res += 'و'; break;
        case 'x': res += 'كس'; break;
        case 'y': res += 'ي'; break;
        case 'z': res += 'ز'; break;
        default: res += ch; break;
      }
    }
    // Collapse consecutive duplicate Arabic letters
    return res.replace(/(.)\1+/g, '$1');
  });

  return outWords.join(' ').replace(/\s{2,}/g, ' ').trim();
}

/**
 * Unified cross-script Arabic phonetic consonant skeleton.
 * Strips vowels (ا و ي) and merges phonetically close Arabic consonants so:
 *   "ben 10"   -> "بنتن"
 *   "بن تن"    -> "بنتن"
 *   "بنتن"     -> "بنتن"
 *   "بينتن"    -> "بنتن"
 *   "black clover" -> "بلككلفر"
 *   "بلاك كلوفير"  -> "بلككلفر"
 *   "spider-man"   -> "سبدرمن"
 *   "سبايدرمان"    -> "سبدرمن"
 */
function toPhoneticSkeleton(input) {
  const arText = transliterateEnglishToArabic(input);
  if (!arText) return '';
  let s = arText.replace(/\s+/g, '');
  // Merge phonetically similar Arabic consonants
  s = s
    .replace(/[طت]/g, 'ت')
    .replace(/[صسث]/g, 'س')
    .replace(/[ذزظ]/g, 'ز')
    .replace(/[ضد]/g, 'د')
    .replace(/[قك]/g, 'ك')
    .replace(/[حه]/g, 'ه')
    .replace(/[عغ]/g, 'ج');
  // Strip vowel glides (ا و ي) except keep leading vowel if very short
  const stripped = s.replace(/[اوي]/g, '');
  const base = stripped.length >= 2 ? stripped : s;
  // Collapse consecutive duplicates
  return base.replace(/(.)\1+/g, '$1');
}

/**
 * Load extensible synonym/transliteration dictionary from config/search-synonyms.json
 * with safe in-memory fallback (works both natively and inside pkg EXE).
 */
function loadSynonymsData() {
  const candidates = [
    path.join(__dirname, '..', 'config', 'search-synonyms.json'),
    path.join(process.cwd(), 'config', 'search-synonyms.json')
  ];
  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) {
        const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
        if (parsed && Array.isArray(parsed.groups)) {
          return parsed;
        }
      }
    } catch (_e) { /* fallback below */ }
  }
  return BUILTIN_FALLBACK_SYNONYMS;
}

function buildSynonymLookup(rawData) {
  const phraseGroups = [];
  const compactToGroupIdx = new Map();
  const normToGroupIdx = new Map();
  const tokenToGroupIdx = new Map();
  const wordEquiv = new Map();

  const groups = Array.isArray(rawData.groups) ? rawData.groups : [];
  for (let gi = 0; gi < groups.length; gi += 1) {
    const grp = groups[gi];
    if (!Array.isArray(grp) || grp.length === 0) continue;
    const normVariants = [];
    const compactVariants = [];
    const seenN = new Set();
    const seenC = new Set();

    for (const rawTerm of grp) {
      const n = normalizeArabicSearchText(rawTerm);
      const c = toCompactSearchText(n);
      if (n && !seenN.has(n)) {
        seenN.add(n);
        normVariants.push(n);
      }
      if (c && !seenC.has(c)) {
        seenC.add(c);
        compactVariants.push(c);
      }
    }
    if (!normVariants.length) continue;

    const entry = { normVariants, compactVariants };
    const idx = phraseGroups.length;
    phraseGroups.push(entry);

    for (const n of normVariants) {
      if (!normToGroupIdx.has(n)) normToGroupIdx.set(n, new Set());
      normToGroupIdx.get(n).add(idx);
      for (const tok of n.split(' ')) {
        if (tok.length >= 2) {
          if (!tokenToGroupIdx.has(tok)) tokenToGroupIdx.set(tok, new Set());
          tokenToGroupIdx.get(tok).add(idx);
        }
      }
    }
    for (const c of compactVariants) {
      if (!compactToGroupIdx.has(c)) compactToGroupIdx.set(c, new Set());
      compactToGroupIdx.get(c).add(idx);
      if (c.length >= 2) {
        if (!tokenToGroupIdx.has(c)) tokenToGroupIdx.set(c, new Set());
        tokenToGroupIdx.get(c).add(idx);
      }
    }
  }

  // Bidirectional single-word synonym map
  const wm = rawData.wordMap && typeof rawData.wordMap === 'object' ? rawData.wordMap : {};
  for (const [k, list] of Object.entries(wm)) {
    const allTerms = [k, ...(Array.isArray(list) ? list : [])]
      .map((t) => normalizeArabicSearchText(t))
      .filter(Boolean);
    const unique = Array.from(new Set(allTerms));
    for (const t of unique) {
      if (!wordEquiv.has(t)) wordEquiv.set(t, new Set());
      const bucket = wordEquiv.get(t);
      for (const peer of unique) {
        if (peer !== t) bucket.add(peer);
      }
    }
  }

  return { phraseGroups, compactToGroupIdx, normToGroupIdx, tokenToGroupIdx, wordEquiv };
}

let SYNONYM_LOOKUP = buildSynonymLookup(loadSynonymsData());

function reloadSearchSynonyms() {
  SYNONYM_LOOKUP = buildSynonymLookup(loadSynonymsData());
  return SYNONYM_LOOKUP;
}

/**
 * Given normalized text, find all matching synonym/transliteration variants from the dictionary
 * using an O(tokens) inverted candidate lookup instead of scanning every group.
 */
function findMatchingSynonymVariants(normText, compactText) {
  const matchedGroupIndices = new Set();
  if (normText && SYNONYM_LOOKUP.normToGroupIdx.has(normText)) {
    for (const idx of SYNONYM_LOOKUP.normToGroupIdx.get(normText)) matchedGroupIndices.add(idx);
  }
  if (compactText && SYNONYM_LOOKUP.compactToGroupIdx.has(compactText)) {
    for (const idx of SYNONYM_LOOKUP.compactToGroupIdx.get(compactText)) matchedGroupIndices.add(idx);
  }

  // Fast O(tokens) candidate group lookup
  if (normText && normText.length >= 3) {
    const candidateGroups = new Set();
    const parts = normText.split(' ');
    for (let i = 0; i < parts.length; i += 1) {
      const p = parts[i];
      if (p.length >= 2) {
        const gSet = SYNONYM_LOOKUP.tokenToGroupIdx.get(p);
        if (gSet) {
          for (const gi of gSet) candidateGroups.add(gi);
        }
      }
    }
    if (compactText && compactText.length >= 3) {
      const cgSet = SYNONYM_LOOKUP.tokenToGroupIdx.get(compactText);
      if (cgSet) {
        for (const gi of cgSet) candidateGroups.add(gi);
      }
    }

    for (const gi of candidateGroups) {
      if (matchedGroupIndices.has(gi)) continue;
      const grp = SYNONYM_LOOKUP.phraseGroups[gi];
      let hit = false;
      for (const v of grp.normVariants) {
        if (v.length >= 3 && (normText.includes(v) || (normText.length >= 4 && normText.length / v.length >= 0.55 && v.includes(normText)))) {
          hit = true;
          break;
        }
      }
      if (!hit && compactText && compactText.length >= 4) {
        for (const cv of grp.compactVariants) {
          if (cv.length >= 4 && (compactText.includes(cv) || (compactText.length / cv.length >= 0.6 && cv.includes(compactText)))) {
            hit = true;
            break;
          }
        }
      }
      if (hit) matchedGroupIndices.add(gi);
    }
  }

  const norms = new Set();
  const compacts = new Set();
  for (const idx of matchedGroupIndices) {
    const grp = SYNONYM_LOOKUP.phraseGroups[idx];
    for (const n of grp.normVariants) norms.add(n);
    for (const c of grp.compactVariants) compacts.add(c);
  }
  return {
    norms: Array.from(norms),
    compacts: Array.from(compacts),
    groupIds: Array.from(matchedGroupIndices)
  };
}

/**
 * Expand individual tokens using wordMap + Arabic/English transliteration.
 */
function expandQueryTokens(tokens) {
  const expanded = new Set(tokens);
  for (const tok of tokens) {
    const peers = SYNONYM_LOOKUP.wordEquiv.get(tok);
    if (peers) {
      for (const p of peers) expanded.add(p);
    }
    if (LATIN_CHAR_RE.test(tok)) {
      const ar = transliterateEnglishToArabic(tok);
      if (ar && ar.length >= 2) expanded.add(ar);
    }
  }
  return Array.from(expanded);
}

/**
 * Extract clean array of optional aliases / altTitles from string or JSON/CSV.
 */
function parseAltTitles(rawAltTitles) {
  if (!rawAltTitles) return [];
  if (Array.isArray(rawAltTitles)) {
    return rawAltTitles.map((s) => String(s || '').trim()).filter(Boolean).slice(0, 20);
  }
  const str = String(rawAltTitles).trim();
  if (!str) return [];
  if (str.startsWith('[')) {
    try {
      const arr = JSON.parse(str);
      if (Array.isArray(arr)) {
        return arr.map((s) => String(s || '').trim()).filter(Boolean).slice(0, 20);
      }
    } catch (_e) {}
  }
  return str.split(/[,،|\n;]+/).map((s) => s.trim()).filter(Boolean).slice(0, 20);
}

/**
 * Character bigrams / trigrams for Dice similarity.
 */
function buildNgrams(str, n = 2) {
  const s = String(str || '');
  const set = new Set();
  if (!s) return set;
  if (s.length <= n) {
    set.add(s);
    return set;
  }
  for (let i = 0; i <= s.length - n; i += 1) {
    set.add(s.slice(i, i + n));
  }
  return set;
}

function diceSimilaritySets(setA, setB) {
  if (!setA || !setB || setA.size === 0 || setB.size === 0) return 0;
  let inter = 0;
  const [small, big] = setA.size <= setB.size ? [setA, setB] : [setB, setA];
  for (const g of small) {
    if (big.has(g)) inter += 1;
  }
  return (2 * inter) / (setA.size + setB.size);
}

/**
 * Bounded Levenshtein edit distance (returns maxDist + 1 early when exceeded).
 */
function boundedLevenshtein(a, b, maxDist = 4) {
  const s1 = String(a || '');
  const s2 = String(b || '');
  const len1 = s1.length;
  const len2 = s2.length;
  if (s1 === s2) return 0;
  if (Math.abs(len1 - len2) > maxDist) return maxDist + 1;
  if (len1 === 0) return len2 <= maxDist ? len2 : maxDist + 1;
  if (len2 === 0) return len1 <= maxDist ? len1 : maxDist + 1;

  let prev = new Array(len2 + 1);
  let curr = new Array(len2 + 1);
  for (let j = 0; j <= len2; j += 1) prev[j] = j;

  for (let i = 1; i <= len1; i += 1) {
    curr[0] = i;
    let rowMin = curr[0];
    const c1 = s1.charCodeAt(i - 1);
    for (let j = 1; j <= len2; j += 1) {
      const cost = c1 === s2.charCodeAt(j - 1) ? 0 : 1;
      const val = Math.min(
        prev[j] + 1,
        curr[j - 1] + 1,
        prev[j - 1] + cost
      );
      curr[j] = val;
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > maxDist) return maxDist + 1;
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[len2];
}

function levenshteinSimilarity(a, b, maxDist = 4) {
  const maxLen = Math.max(a.length, b.length);
  if (maxLen === 0) return 0;
  const dist = boundedLevenshtein(a, b, maxDist);
  if (dist > maxDist) return 0;
  return 1 - (dist / maxLen);
}

/**
 * Prepare a query profile ONCE per search request.
 */
function isSyntaxOrInjectionProbe(rawQuery) {
  const s = String(rawQuery || '');
  if (!s) return false;
  if (/(--|;|\/\*|\*\/|\bunion\s+select\b|\bdrop\s+table\b|\bselect\s+.+\s+from\b|'\s*or\s*'?\d|"\s*or\s*"?\d)/i.test(s)) {
    return true;
  }
  return false;
}

function buildSmartQueryProfile(rawQuery) {
  const raw = String(rawQuery || '').trim().slice(0, 140);
  const strictOnly = isSyntaxOrInjectionProbe(raw);
  const norm = normalizeArabicSearchText(raw);
  const cleanNorm = strictOnly ? norm : stripMediaNoiseForSearch(norm);
  const compact = toCompactSearchText(norm);
  const cleanCompact = toCompactSearchText(cleanNorm);
  const effectiveNorm = cleanNorm || norm;
  const tokens = tokenizeNormalizedText(effectiveNorm);
  const synPrimary = strictOnly ? { norms: [], compacts: [], groupIds: [] } : findMatchingSynonymVariants(norm, compact);
  const synClean = (!strictOnly && cleanNorm && cleanNorm !== norm)
    ? findMatchingSynonymVariants(cleanNorm, cleanCompact)
    : { norms: [], compacts: [], groupIds: [] };
  const syn = {
    norms: Array.from(new Set([...synPrimary.norms, ...synClean.norms])),
    compacts: Array.from(new Set([...synPrimary.compacts, ...synClean.compacts])),
    groupIds: Array.from(new Set([...synPrimary.groupIds, ...synClean.groupIds]))
  };
  const arTranslit = !strictOnly && LATIN_CHAR_RE.test(effectiveNorm) ? transliterateEnglishToArabic(effectiveNorm) : effectiveNorm;
  const arTranslitCompact = toCompactSearchText(arTranslit);
  const phoneticSkeleton = strictOnly ? '' : toPhoneticSkeleton(effectiveNorm);
  const tokenPhonetics = strictOnly ? [] : tokens.map((t) => toPhoneticSkeleton(t)).filter((p) => p.length >= 2);
  const expandedTokens = strictOnly ? tokens : expandQueryTokens(tokens);

  const compactVariants = Array.from(new Set([
    compact,
    cleanCompact,
    arTranslitCompact,
    ...syn.compacts
  ].filter(Boolean)));

  const normVariants = Array.from(new Set([
    norm,
    cleanNorm,
    arTranslit,
    ...syn.norms
  ].filter(Boolean)));

  const phoneticVariants = Array.from(new Set([
    phoneticSkeleton,
    ...syn.norms.map((v) => toPhoneticSkeleton(v))
  ].filter((p) => p && p.length >= 2)));

  return {
    raw,
    strictOnly,
    norm,
    cleanNorm,
    compact,
    cleanCompact,
    tokens,
    expandedTokens,
    normVariants,
    compactVariants,
    phoneticSkeleton,
    phoneticVariants,
    tokenPhonetics,
    synonymGroupIds: new Set(syn.groupIds),
    bigramsCompact: buildNgrams(cleanCompact || compact, 2),
    bigramsPhonetic: buildNgrams(phoneticSkeleton, 2),
    trigramsCompact: buildNgrams(cleanCompact || compact, 3)
  };
}

/**
 * Precompute a lightweight searchable document profile for an item or section.
 * Cached in memory so scanning 1,200+ items takes ~2-4ms.
 */
function buildSmartDocProfile({ title = '', rawName = '', altTitles = '', subtitle = '', sectionName = '', category = '', relativePath = '', description = '', releaseYear = null } = {}) {
  const parsedAlts = parseAltTitles(altTitles);
  const titleParts = [title, rawName, ...parsedAlts].filter(Boolean);
  const titleNorm = normalizeArabicSearchText(titleParts.join(' '));
  const primaryTitleNorm = normalizeArabicSearchText(title || rawName || '');
  const primaryTitleCompact = toCompactSearchText(primaryTitleNorm);

  const metaNorm = normalizeArabicSearchText([subtitle, sectionName, category, releaseYear ? String(releaseYear) : ''].filter(Boolean).join(' '));
  const bodyNorm = normalizeArabicSearchText([relativePath, description].filter(Boolean).join(' '));
  const fullNorm = [titleNorm, metaNorm, bodyNorm].filter(Boolean).join(' ');

  // Individual title/alias candidates (direct forms vs synonym forms kept distinct for accurate matchType!)
  const titleFormsNorm = new Set();
  const titleFormsCompact = new Set();
  const synFormsNorm = new Set();
  const synFormsCompact = new Set();
  const phoneticForms = new Set();
  const synGroupIds = new Set();

  const seenCandidates = new Set();
  const ingestCandidate = (cand) => {
    const cn = normalizeArabicSearchText(cand);
    if (!cn || seenCandidates.has(cn)) return;
    seenCandidates.add(cn);
    const cc = toCompactSearchText(cn);
    titleFormsNorm.add(cn);
    if (cc) titleFormsCompact.add(cc);
    if (LATIN_CHAR_RE.test(cn)) {
      const arT = transliterateEnglishToArabic(cn);
      if (arT) {
        synFormsNorm.add(arT);
        synFormsCompact.add(toCompactSearchText(arT));
      }
    }
    const sk = toPhoneticSkeleton(cn);
    if (sk && sk.length >= 2) phoneticForms.add(sk);

    const syn = findMatchingSynonymVariants(cn, cc);
    for (const gid of syn.groupIds) synGroupIds.add(gid);
    for (const sn of syn.norms) synFormsNorm.add(sn);
    for (const sc of syn.compacts) synFormsCompact.add(sc);
  };

  for (const cand of [title, rawName, ...parsedAlts, subtitle, sectionName]) {
    if (!cand) continue;
    ingestCandidate(cand);
    const stripped = stripMediaNoiseForSearch(cand);
    if (stripped && stripped.length >= 2) ingestCandidate(stripped);
  }

  // Also check parent folder names in relativePath for series/season matching
  if (relativePath) {
    const segs = String(relativePath).split(/[\\/]+/).filter(Boolean);
    for (const seg of segs) {
      const cleanSeg = seg.replace(/\.[a-z0-9]{2,5}$/i, '');
      if (cleanSeg) ingestCandidate(cleanSeg);
    }
  }

  const primaryPhonetic = toPhoneticSkeleton(primaryTitleNorm);
  if (primaryPhonetic && primaryPhonetic.length >= 2) phoneticForms.add(primaryPhonetic);

  const titleTokens = tokenizeNormalizedText(titleNorm);
  const fullTokens = tokenizeNormalizedText(fullNorm);
  const titleTokenPhonetics = titleTokens.map((t) => toPhoneticSkeleton(t)).filter((p) => p.length >= 2);

  return {
    primaryTitleNorm,
    primaryTitleCompact,
    titleNorm,
    fullNorm,
    fullCompact: toCompactSearchText(fullNorm),
    titleFormsNorm: Array.from(titleFormsNorm),
    titleFormsCompact: Array.from(titleFormsCompact),
    synFormsNorm: Array.from(synFormsNorm),
    synFormsCompact: Array.from(synFormsCompact),
    phoneticForms: Array.from(phoneticForms),
    primaryPhonetic,
    synGroupIds,
    titleTokens,
    fullTokenSet: new Set(fullTokens),
    titleTokenPhonetics,
    _bigramsPrimary: null,
    _bigramsPhonetic: null
  };
}

/**
 * Score a document profile against a query profile.
 * Returns { score, matchType: 'exact'|'prefix'|'substring'|'compact'|'synonym'|'phonetic'|'fuzzy'|'none', isFuzzy }.
 */
function scoreSmartDocument(queryProfile, docProfile, { allowFuzzy = true } = {}) {
  if (!queryProfile || !queryProfile.norm || !docProfile) {
    return { score: 0, matchType: 'none', isFuzzy: false };
  }

  const qNorm = queryProfile.norm;
  const qCompact = queryProfile.compact;
  if (queryProfile.strictOnly) {
    // Only allow literal exact/substring match on raw normalized query for syntax-heavy probes
    if (docProfile.primaryTitleNorm === qNorm || docProfile.fullNorm.includes(queryProfile.raw.toLowerCase())) {
      return { score: 150, matchType: 'exact', isFuzzy: false };
    }
    return { score: 0, matchType: 'none', isFuzzy: false };
  }

  // 1. Direct exact / prefix / substring on primary title
  if (docProfile.primaryTitleNorm === qNorm || docProfile.primaryTitleCompact === qCompact) {
    return { score: 240, matchType: 'exact', isFuzzy: false };
  }
  if (docProfile.primaryTitleNorm.startsWith(qNorm) || (qCompact.length >= 2 && docProfile.primaryTitleCompact.startsWith(qCompact))) {
    return { score: 195, matchType: 'prefix', isFuzzy: false };
  }

  // 2. Direct exact / prefix / substring across title, rawName, altTitles, subtitle & section
  let bestDirect = 0;
  let bestDirectType = 'none';

  for (const form of docProfile.titleFormsNorm) {
    if (form === qNorm) {
      bestDirect = Math.max(bestDirect, 215);
      bestDirectType = 'exact';
    } else if (form.startsWith(qNorm)) {
      bestDirect = Math.max(bestDirect, 175);
      if (bestDirectType === 'none') bestDirectType = 'prefix';
    } else if (form.includes(qNorm)) {
      bestDirect = Math.max(bestDirect, 145);
      if (bestDirectType === 'none') bestDirectType = 'substring';
    }
  }

  // 3. Space-insensitive compact matching ("أحمد وأحمد" <-> "احمدواحمد", "بن تن" <-> "بنتن")
  //    Also check noise-cleaned query form ("فيلم العارف HD" -> "العارف")
  const qCleanNorm = queryProfile.cleanNorm || '';
  const qCleanCompact = queryProfile.cleanCompact || '';
  if (qCleanNorm && qCleanNorm !== qNorm && bestDirect < 210) {
    for (const form of docProfile.titleFormsNorm) {
      if (form === qCleanNorm) {
        bestDirect = Math.max(bestDirect, 212);
        bestDirectType = 'exact';
      } else if (form.startsWith(qCleanNorm)) {
        bestDirect = Math.max(bestDirect, 172);
        if (bestDirectType === 'none') bestDirectType = 'prefix';
      } else if (qCleanNorm.length >= 3 && form.includes(qCleanNorm)) {
        bestDirect = Math.max(bestDirect, 142);
        if (bestDirectType === 'none') bestDirectType = 'substring';
      }
    }
  }
  if (qCompact.length >= 2) {
    for (const cForm of docProfile.titleFormsCompact) {
      if (cForm === qCompact || (qCleanCompact && qCleanCompact.length >= 2 && cForm === qCleanCompact)) {
        bestDirect = Math.max(bestDirect, 210);
        bestDirectType = 'compact';
      } else if (cForm.startsWith(qCompact) || (qCleanCompact && qCleanCompact.length >= 2 && cForm.startsWith(qCleanCompact))) {
        bestDirect = Math.max(bestDirect, 170);
        if (bestDirectType === 'none') bestDirectType = 'compact';
      } else if ((qCompact.length >= 3 && cForm.includes(qCompact)) || (qCleanCompact && qCleanCompact.length >= 3 && cForm.includes(qCleanCompact))) {
        bestDirect = Math.max(bestDirect, 140);
        if (bestDirectType === 'none') bestDirectType = 'compact';
      }
    }
  }

  // 4. Synonym & auto-transliteration forms (e.g. "بلاك كلوفر" / "بلاك اوفر" <-> "Black Clover")
  if (bestDirect < 185) {
    for (const sForm of docProfile.synFormsNorm) {
      if (sForm === qNorm) {
        bestDirect = Math.max(bestDirect, 190);
        bestDirectType = 'synonym';
      } else if (sForm.startsWith(qNorm)) {
        bestDirect = Math.max(bestDirect, 165);
        if (bestDirectType === 'none') bestDirectType = 'synonym';
      } else if (qNorm.length >= 3 && sForm.includes(qNorm)) {
        bestDirect = Math.max(bestDirect, 138);
        if (bestDirectType === 'none') bestDirectType = 'synonym';
      }
    }
    if (qCompact.length >= 3) {
      for (const scForm of docProfile.synFormsCompact) {
        if (scForm === qCompact) {
          bestDirect = Math.max(bestDirect, 188);
          bestDirectType = 'synonym';
        } else if (scForm.startsWith(qCompact)) {
          bestDirect = Math.max(bestDirect, 160);
          if (bestDirectType === 'none') bestDirectType = 'synonym';
        } else if (scForm.includes(qCompact)) {
          bestDirect = Math.max(bestDirect, 135);
          if (bestDirectType === 'none') bestDirectType = 'synonym';
        }
      }
    }
  }

  // 5. Query synonym / transliterated variants vs doc forms
  if (bestDirect < 170) {
    for (const qv of queryProfile.compactVariants) {
      if (!qv || qv.length < 3 || qv === qCompact) continue;
      for (const cForm of docProfile.titleFormsCompact) {
        if (cForm === qv) {
          bestDirect = Math.max(bestDirect, 185);
          bestDirectType = 'synonym';
        } else if (cForm.startsWith(qv)) {
          bestDirect = Math.max(bestDirect, 155);
          if (bestDirectType === 'none') bestDirectType = 'synonym';
        } else if (cForm.includes(qv)) {
          bestDirect = Math.max(bestDirect, 130);
          if (bestDirectType === 'none') bestDirectType = 'synonym';
        }
      }
    }
  }

  // 6. Synonym group intersection (instant bidirectional match like "بلاك اوفر" <-> "Black Clover")
  if (bestDirect < 175 && queryProfile.synonymGroupIds.size > 0 && docProfile.synGroupIds.size > 0) {
    for (const gid of queryProfile.synonymGroupIds) {
      if (docProfile.synGroupIds.has(gid)) {
        bestDirect = Math.max(bestDirect, 178);
        bestDirectType = 'synonym';
        break;
      }
    }
  }

  // 7. Full text / token overlap (all query tokens matched; short <=2 char tokens require exact token match)
  if (bestDirect < 130 && queryProfile.tokens.length > 0) {
    let matchedCount = 0;
    for (const qt of queryProfile.tokens) {
      const tokenHit = qt.length <= 2
        ? docProfile.fullTokenSet.has(qt)
        : (docProfile.fullTokenSet.has(qt) || docProfile.fullNorm.includes(qt));
      if (tokenHit) {
        matchedCount += 1;
        continue;
      }
      const peers = SYNONYM_LOOKUP.wordEquiv.get(qt);
      if (peers) {
        let peerHit = false;
        for (const p of peers) {
          if (p.length <= 2 ? docProfile.fullTokenSet.has(p) : docProfile.fullNorm.includes(p)) {
            peerHit = true;
            break;
          }
        }
        if (peerHit) {
          matchedCount += 1;
          continue;
        }
      }
      if (LATIN_CHAR_RE.test(qt)) {
        const arTok = transliterateEnglishToArabic(qt);
        if (arTok && arTok.length >= 2 && docProfile.fullNorm.includes(arTok)) {
          matchedCount += 1;
          continue;
        }
      }
    }
    if (matchedCount === queryProfile.tokens.length) {
      bestDirect = Math.max(bestDirect, 125);
      if (bestDirectType === 'none') bestDirectType = 'substring';
    }
  }

  // 8. Full compact fallback (e.g. query spans title + section/path without spaces)
  if (bestDirect < 115 && qCompact.length >= 3 && docProfile.fullCompact.includes(qCompact)) {
    bestDirect = Math.max(bestDirect, 118);
    if (bestDirectType === 'none') bestDirectType = 'compact';
  }

  // 9. Cross-script Phonetic Consonant Skeleton match ("بينتن" == "ben 10" == "بنتن", "ديكستر" == "dexter")
  if (bestDirect < 150 && queryProfile.phoneticSkeleton.length >= 3) {
    const qSk = queryProfile.phoneticSkeleton;
    for (const dSk of docProfile.phoneticForms) {
      if (!dSk || dSk.length < 3) continue;
      if (dSk === qSk) {
        bestDirect = Math.max(bestDirect, 162);
        bestDirectType = 'phonetic';
        break;
      }
      if (dSk.startsWith(qSk) && qSk.length >= 3) {
        bestDirect = Math.max(bestDirect, 138);
        if (bestDirectType === 'none') bestDirectType = 'phonetic';
      } else if (dSk.includes(qSk) && qSk.length >= 4) {
        bestDirect = Math.max(bestDirect, 120);
        if (bestDirectType === 'none') bestDirectType = 'phonetic';
      }
    }
  }

  if (bestDirect > 0) {
    return { score: bestDirect, matchType: bestDirectType, isFuzzy: false };
  }

  if (!allowFuzzy || qCompact.length < 3) {
    return { score: 0, matchType: 'none', isFuzzy: false };
  }

  // 10. Fuzzy Matching (Levenshtein + Bigram Dice + Phonetic Distance + Token Fuzzy Overlap)
  let bestFuzzy = 0;

  // 10a. Compact Levenshtein & Bigram Dice against title + synonym forms
  const maxEditCompact = qCompact.length <= 4 ? 1 : (qCompact.length <= 8 ? 2 : 3);
  for (const cForm of docProfile.titleFormsCompact) {
    if (!cForm || cForm.length < 3) continue;
    const lev = levenshteinSimilarity(qCompact, cForm, maxEditCompact);
    if (lev >= 0.62) bestFuzzy = Math.max(bestFuzzy, lev * 95);
  }
  for (const scForm of docProfile.synFormsCompact) {
    if (!scForm || scForm.length < 3) continue;
    const lev = levenshteinSimilarity(qCompact, scForm, maxEditCompact);
    if (lev >= 0.62) bestFuzzy = Math.max(bestFuzzy, lev * 92);
  }
  if (!docProfile._bigramsPrimary) {
    docProfile._bigramsPrimary = buildNgrams(docProfile.primaryTitleCompact, 2);
  }
  if (docProfile._bigramsPrimary.size > 0) {
    const dice = diceSimilaritySets(queryProfile.bigramsCompact, docProfile._bigramsPrimary);
    if (dice >= 0.52) bestFuzzy = Math.max(bestFuzzy, dice * 82);
  }

  // 10b. Phonetic skeleton fuzzy match (handles e.g. "بلاك اوفر" -> "Black Clover", "سبايدرمين" -> "Spider-Man")
  if (queryProfile.phoneticSkeleton.length >= 4) {
    const qSk = queryProfile.phoneticSkeleton;
    const maxEditSk = qSk.length <= 5 ? 1 : (qSk.length <= 9 ? 2 : 3);
    for (const dSk of docProfile.phoneticForms) {
      if (!dSk || dSk.length < 3) continue;
      const levSk = levenshteinSimilarity(qSk, dSk, maxEditSk);
      if (levSk >= 0.62) bestFuzzy = Math.max(bestFuzzy, levSk * 92);
      if (dSk.length > qSk.length + 1 && dSk.length <= qSk.length + 12) {
        const prefixSlice = dSk.slice(0, qSk.length + 1);
        const levPref = levenshteinSimilarity(qSk, prefixSlice, maxEditSk);
        if (levPref >= 0.65) bestFuzzy = Math.max(bestFuzzy, levPref * 86);
      }
    }
    if (!docProfile._bigramsPhonetic) {
      docProfile._bigramsPhonetic = buildNgrams(docProfile.primaryPhonetic, 2);
    }
    if (docProfile._bigramsPhonetic.size > 0) {
      const diceSk = diceSimilaritySets(queryProfile.bigramsPhonetic, docProfile._bigramsPhonetic);
      if (diceSk >= 0.55) bestFuzzy = Math.max(bestFuzzy, diceSk * 80);
    }
  }

  // 10c. Token-level fuzzy overlap (handles multi-word typos like "اتاك تايتن" or "بلاك اوفر")
  if (queryProfile.tokens.length >= 2 && docProfile.titleTokens.length >= 1) {
    let tokenSimSum = 0;
    let strongHits = 0;
    for (let qi = 0; qi < queryProfile.tokens.length; qi += 1) {
      const qt = queryProfile.tokens[qi];
      const qtp = toPhoneticSkeleton(qt);
      let tokBest = 0;
      for (const dt of docProfile.titleTokens) {
        if (dt === qt || dt.startsWith(qt) || (qt.length >= 3 && dt.includes(qt))) {
          tokBest = 1;
          break;
        }
        const levT = levenshteinSimilarity(qt, dt, qt.length <= 4 ? 1 : 2);
        if (levT > tokBest) tokBest = levT;
      }
      if (tokBest < 0.85 && qtp.length >= 2) {
        for (const dtp of docProfile.titleTokenPhonetics) {
          if (dtp === qtp) {
            tokBest = Math.max(tokBest, 0.92);
            break;
          }
          const levP = levenshteinSimilarity(qtp, dtp, qtp.length <= 4 ? 1 : 2);
          if (levP * 0.9 > tokBest) tokBest = levP * 0.9;
        }
      }
      if (tokBest >= 0.65) strongHits += 1;
      tokenSimSum += tokBest;
    }
    const avgTokSim = tokenSimSum / queryProfile.tokens.length;
    if (avgTokSim >= 0.64 && strongHits >= Math.ceil(queryProfile.tokens.length * 0.6)) {
      bestFuzzy = Math.max(bestFuzzy, avgTokSim * 88);
    }
  }

  if (bestFuzzy >= 52) {
    return { score: Math.round(bestFuzzy * 10) / 10, matchType: 'fuzzy', isFuzzy: true };
  }

  return { score: 0, matchType: 'none', isFuzzy: false };
}

/**
 * Generate enriched index tokens (including compact, transliterated Arabic, and synonym tokens)
 * for storing inside SQLite `search_tokens` for instant B-tree prefix queries.
 */
function buildEnrichedIndexTokens(textFields = []) {
  const tokens = new Set();
  for (const raw of textFields) {
    if (!raw) continue;
    const norm = normalizeArabicSearchText(raw);
    if (!norm) continue;
    for (const t of tokenizeNormalizedText(norm)) tokens.add(t);
    const compact = toCompactSearchText(norm);
    if (compact.length >= 2 && compact.length <= 48) tokens.add(compact);
    if (LATIN_CHAR_RE.test(norm)) {
      const ar = transliterateEnglishToArabic(norm);
      for (const t of tokenizeNormalizedText(ar)) tokens.add(t);
      const arCompact = toCompactSearchText(ar);
      if (arCompact.length >= 2 && arCompact.length <= 48) tokens.add(arCompact);
    }
    const syn = findMatchingSynonymVariants(norm, compact);
    for (const sn of syn.norms) {
      for (const t of tokenizeNormalizedText(sn)) tokens.add(t);
    }
    for (const sc of syn.compacts) {
      if (sc.length >= 2 && sc.length <= 48) tokens.add(sc);
    }
  }
  return Array.from(tokens).slice(0, 80);
}

module.exports = {
  normalizeArabicDigits,
  normalizeArabicSearchText,
  stripMediaNoiseForSearch,
  toCompactSearchText,
  tokenizeNormalizedText,
  transliterateEnglishToArabic,
  toPhoneticSkeleton,
  parseAltTitles,
  findMatchingSynonymVariants,
  expandQueryTokens,
  reloadSearchSynonyms,
  boundedLevenshtein,
  levenshteinSimilarity,
  buildNgrams,
  diceSimilaritySets,
  buildSmartQueryProfile,
  buildSmartDocProfile,
  scoreSmartDocument,
  buildEnrichedIndexTokens
};
