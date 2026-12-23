'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const { startServer } = require('../server');
const { createDatabase } = require('../database');

// Valid 1x1 PNG bytes for real movie posters on disk
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64'
);

function httpRequest({ port, method = 'GET', reqPath, headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const payload = body !== null && typeof body === 'object' && !Buffer.isBuffer(body)
      ? Buffer.from(JSON.stringify(body), 'utf8')
      : (typeof body === 'string' ? Buffer.from(body, 'utf8') : body);

    const reqHeaders = { ...headers };
    if (payload && !reqHeaders['Content-Type']) {
      reqHeaders['Content-Type'] = 'application/json; charset=utf-8';
    }
    if (payload) {
      reqHeaders['Content-Length'] = Buffer.byteLength(payload);
    }

    const req = http.request(
      { hostname: '127.0.0.1', port, path: reqPath, method, headers: reqHeaders },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks);
          let json = null;
          try { json = JSON.parse(raw.toString('utf8')); } catch (_e) {}
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: raw.toString('utf8'),
            raw,
            json
          });
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function extractCookiePair(setCookieHeader, cookieName) {
  const list = Array.isArray(setCookieHeader) ? setCookieHeader : (setCookieHeader ? [setCookieHeader] : []);
  for (const item of list) {
    const firstPart = String(item).split(';')[0].trim();
    if (firstPart.startsWith(`${cookieName}=`)) return firstPart;
  }
  return '';
}

function createDiskMovie(dirPath, { videoName, posterName = 'poster.png', subName = null }) {
  fs.mkdirSync(dirPath, { recursive: true });
  fs.writeFileSync(path.join(dirPath, videoName), Buffer.alloc(4096, 0x33));
  fs.writeFileSync(path.join(dirPath, posterName), TINY_PNG);
  if (subName) {
    fs.writeFileSync(
      path.join(dirPath, subName),
      '1\n00:00:01,000 --> 00:00:04,000\nمرحباً بكم في مجلة الكامل\n',
      'utf8'
    );
  }
}

const { createSafeTestTempDir } = require('./test-tmp');

async function runPhase9Tests() {
  const tmpDir = createSafeTestTempDir('alkamel-phase9-');
  const tmpDbPath = path.join(tmpDir, 'magazine.db');
  const tmpBackupsDir = path.join(tmpDir, 'backups');
  const moviesRoot = path.join(tmpDir, 'movies_library');
  const arabic2025Dir = path.join(moviesRoot, 'أفلام عربي', '2025 عربي');
  const action2024Dir = path.join(moviesRoot, 'أكشن', '2024');
  const docs2023Dir = path.join(moviesRoot, 'وثائقي', '2023');

  // Create real movie folders & files on disk for scanner ingestion
  createDiskMovie(path.join(arabic2025Dir, 'أبطال الصحراء (2025)'), {
    videoName: 'abtal_sahra_2025.mp4',
    posterName: 'poster.png',
    subName: 'arabic.srt'
  });
  createDiskMovie(path.join(arabic2025Dir, 'رحلة الحياة في القاهرة 2025'), {
    videoName: 'hayat_cairo.mp4',
    posterName: 'cover.png'
  });
  createDiskMovie(path.join(action2024Dir, 'صقر الليل 2024 أكشن'), {
    videoName: 'saqr_allayl.mp4',
    posterName: 'poster.png'
  });
  createDiskMovie(path.join(docs2023Dir, 'أسرار الكون العظيم (2023)'), {
    videoName: 'universe_secrets.mp4',
    posterName: 'poster.png'
  });

  const adminPassword = `Adm9-${crypto.randomBytes(6).toString('hex')}`;
  const userAPassword = `Usr9A-${crypto.randomBytes(6).toString('hex')}`;
  const userBPassword = `Usr9B-${crypto.randomBytes(6).toString('hex')}`;
  const wasmPath = path.join(__dirname, '..', 'node_modules', 'sql.js', 'dist', 'sql-wasm.wasm');

  let instance = null;

  const startOptions = () => ({
    host: '127.0.0.1',
    port: 0,
    silent: true,
    skipPidFile: true,
    disableSignalHandlers: true,
    dbPath: tmpDbPath,
    backupsDir: tmpBackupsDir,
    skipConfigFileSave: true,
    preserveDbNetworkSettings: true
  });

  try {
    instance = await startServer(startOptions());
    const port = instance.port;

    // 1. Setup real admin account via official setup endpoint (no hardcoded default passwords)
    const setupRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/admin/auth/setup',
      headers: { 'X-Requested-With': 'XMLHttpRequest' },
      body: { username: 'phase9admin', displayName: 'مدير البحث والمكتبة', password: adminPassword, remember: true }
    });
    assert.strictEqual(setupRes.status, 201, `Admin setup failed: ${setupRes.body}`);
    const adminCookie = extractCookiePair(setupRes.headers['set-cookie'], 'alkamel_admin_sid');
    assert.ok(adminCookie, 'Admin session cookie must be issued');

    const adminHeaders = {
      Cookie: adminCookie,
      'X-Requested-With': 'XMLHttpRequest'
    };

    // 2. Create real Sections (Movies Library bound to real disk folder + Articles + Subsection + Restricted Private Section)
    const secMoviesRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/admin/sections',
      headers: adminHeaders,
      body: {
        name: 'مكتبة الأفلام المختبرة',
        icon: '🎬',
        description: 'مكتبة الأفلام التلقائية من القرص',
        sectionType: 'movies',
        contentMode: 'both',
        scanPaths: [moviesRoot],
        autoScanEnabled: true,
        sortOrder: 1
      }
    });
    assert.strictEqual(secMoviesRes.status, 201, `Create movies section failed: ${secMoviesRes.body}`);
    const moviesSectionId = secMoviesRes.json.section.id;

    // Trigger real disk scan on moviesSectionId
    const scanRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/admin/server/sync-all',
      headers: adminHeaders
    });
    assert.strictEqual(scanRes.status, 200, `Disk scan failed: ${scanRes.body}`);

    // Create Articles Section + Subsection + Restricted VIP Section
    const secArticlesRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/admin/sections',
      headers: adminHeaders,
      body: {
        name: 'مقالات التقنية',
        icon: '📰',
        description: 'مقالات ودروس تقنية محلية',
        sortOrder: 2
      }
    });
    assert.strictEqual(secArticlesRes.status, 201);
    const articlesSectionId = secArticlesRes.json.section.id;

    const secSubTechRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/admin/sections',
      headers: adminHeaders,
      body: {
        name: 'الشبكات المحلية',
        parentId: articlesSectionId,
        icon: '🌐',
        description: 'قسم فرعي للشبكات',
        sortOrder: 1
      }
    });
    assert.strictEqual(secSubTechRes.status, 201);
    const subTechSectionId = secSubTechRes.json.section.id;

    const secPrivateRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/admin/sections',
      headers: adminHeaders,
      body: {
        name: 'الأرشيف الخاص',
        icon: '🔒',
        description: 'قسم محصور بصلاحيات محددة',
        sortOrder: 3
      }
    });
    assert.strictEqual(secPrivateRes.status, 201);
    const privateSectionId = secPrivateRes.json.section.id;

    // Add real manual content items inside sections with explicit category & releaseYear
    const art1Res = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/admin/items',
      headers: adminHeaders,
      body: {
        sectionId: articlesSectionId,
        title: 'إعداد السيرفر المحلي للشبكة المنزلية',
        description: 'دليل عملي لبناء مكتبة محلية سريعة بدون إنترنت',
        itemType: 'article',
        articleBody: 'محتوى تفصيلي حول السيرفر المحلي.',
        category: 'تقنية',
        releaseYear: 2025,
        isFeatured: true
      }
    });
    assert.strictEqual(art1Res.status, 201, `Create article 1 failed: ${art1Res.body}`);
    const art1Id = art1Res.json.item.id;

    const art2Res = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/admin/items',
      headers: adminHeaders,
      body: {
        sectionId: subTechSectionId,
        title: 'حماية الشبكة الداخلية وتنظيم الأجهزة',
        description: 'نصائح تأمين أجهزة العائلة والمكتبة',
        itemType: 'article',
        articleBody: 'خطوات تأمين الشبكة المحلية.',
        category: 'أمن معلومات',
        releaseYear: 2024
      }
    });
    assert.strictEqual(art2Res.status, 201);
    const art2Id = art2Res.json.item.id;

    const privItemRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/admin/items',
      headers: adminHeaders,
      body: {
        sectionId: privateSectionId,
        title: 'ملف أبطال الأرشيف السري 2025',
        description: 'محتوى خاص لا يظهر للمستخدمين المقيدين',
        itemType: 'article',
        articleBody: 'محتوى سري.',
        category: 'سري',
        releaseYear: 2025
      }
    });
    assert.strictEqual(privItemRes.status, 201);
    const privItemId = privItemRes.json.item.id;

    // Create two regular users:
    // - userA allowed ONLY moviesSectionId & articlesSectionId (NOT privateSectionId)
    // - userB allowed ALL sections
    const createUserARes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/admin/users',
      headers: adminHeaders,
      body: {
        username: 'reader_a',
        displayName: 'قارئ أ',
        password: userAPassword,
        role: 'user',
        allowedSectionIds: [moviesSectionId, articlesSectionId]
      }
    });
    assert.strictEqual(createUserARes.status, 201, `Create userA failed: ${createUserARes.body}`);

    const createUserBRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/admin/users',
      headers: adminHeaders,
      body: {
        username: 'reader_b',
        displayName: 'قارئ ب',
        password: userBPassword,
        role: 'user',
        allowedSectionIds: []
      }
    });
    assert.strictEqual(createUserBRes.status, 201);

    // Login userA and userB
    const loginARes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/auth/login',
      headers: { 'X-Requested-With': 'XMLHttpRequest' },
      body: { username: 'reader_a', password: userAPassword, remember: true }
    });
    assert.strictEqual(loginARes.status, 200);
    const cookieA = extractCookiePair(loginARes.headers['set-cookie'], 'alkamel_admin_sid');
    const headersA = { Cookie: cookieA, 'X-Requested-With': 'XMLHttpRequest' };

    const loginBRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/auth/login',
      headers: { 'X-Requested-With': 'XMLHttpRequest' },
      body: { username: 'reader_b', password: userBPassword, remember: true }
    });
    assert.strictEqual(loginBRes.status, 200);
    const cookieB = extractCookiePair(loginBRes.headers['set-cookie'], 'alkamel_admin_sid');
    const headersB = { Cookie: cookieB, 'X-Requested-With': 'XMLHttpRequest' };

    // =========================================================================
    // REQ 1, 4, 5: Arabic Movie Search + Normalization + Partial Matching
    // =========================================================================
    // Search without hamza ("ابطال") must find "أبطال الصحراء (2025)"
    const searchNoHamza = await httpRequest({
      port,
      reqPath: `/api/search?q=${encodeURIComponent('ابطال')}`,
      headers: headersA
    });
    assert.strictEqual(searchNoHamza.status, 200);
    assert.ok(searchNoHamza.json.items.some((i) => i.title.includes('أبطال الصحراء')), 'Arabic search without hamza must match أبطال الصحراء');
    assert.ok(!searchNoHamza.json.items.some((i) => i.id === privItemId), 'Restricted userA must NEVER see private section item in search results');

    // Unrestricted userB CAN see private item when searching "ابطال"
    const searchUserBAbtal = await httpRequest({
      port,
      reqPath: `/api/search?q=${encodeURIComponent('ابطال')}`,
      headers: headersB
    });
    assert.ok(searchUserBAbtal.json.items.some((i) => i.id === privItemId), 'Unrestricted userB must see private item');

    // Teh Marbuta -> Heh normalization ("الحياه القاهره" matches "رحلة الحياة في القاهرة 2025")
    const searchTehMarbuta = await httpRequest({
      port,
      reqPath: `/api/search?q=${encodeURIComponent('الحياه القاهره')}`,
      headers: headersA
    });
    assert.strictEqual(searchTehMarbuta.status, 200);
    assert.ok(searchTehMarbuta.json.items.some((i) => i.title.includes('رحلة الحياة')), 'ة/ه normalization must match رحلة الحياة');

    // Tashkeel (diacritics) stripping
    const searchTashkeel = await httpRequest({
      port,
      reqPath: `/api/search?q=${encodeURIComponent('أَبْطَالُ الصَّحْرَاء')}`,
      headers: headersA
    });
    assert.strictEqual(searchTashkeel.status, 200);
    assert.ok(searchTashkeel.json.items.some((i) => i.title.includes('أبطال الصحراء')), 'Tashkeel diacritics must be stripped cleanly');

    // Arabic-Indic numerals ("٢٠٢٥") must match 2025 items
    const searchArabicDigits = await httpRequest({
      port,
      reqPath: `/api/search?q=${encodeURIComponent('٢٠٢٥')}`,
      headers: headersA
    });
    assert.strictEqual(searchArabicDigits.status, 200);
    assert.ok(searchArabicDigits.json.items.length >= 3, 'Arabic-Indic numerals ٢٠٢٥ must match 2025 items');

    // Partial search (prefix & infix substring)
    const searchPartialPrefix = await httpRequest({
      port,
      reqPath: `/api/search?q=${encodeURIComponent('سيرف')}`,
      headers: headersA
    });
    assert.ok(searchPartialPrefix.json.items.some((i) => i.id === art1Id), 'Partial prefix "سيرف" must match السيرفر');

    const searchPartialInfix = await httpRequest({
      port,
      reqPath: `/api/search?q=${encodeURIComponent('صحرا')}`,
      headers: headersA
    });
    assert.ok(searchPartialInfix.json.items.some((i) => i.title.includes('أبطال الصحراء')), 'Partial infix "صحرا" must match الصحراء');

    // Capture scanned movie IDs for later tests
    const allMoviesRes = await httpRequest({
      port,
      reqPath: `/api/search?sectionId=${moviesSectionId}&limit=50`,
      headers: headersA
    });
    assert.strictEqual(allMoviesRes.status, 200);
    assert.strictEqual(allMoviesRes.json.items.length, 4, `Movies section must return all 4 scanned disk movies, got ${allMoviesRes.json.items.length}`);

    const movieAbtal = allMoviesRes.json.items.find((i) => i.title.includes('أبطال الصحراء'));
    const movieHayat = allMoviesRes.json.items.find((i) => i.title.includes('رحلة الحياة'));
    const movieSaqr = allMoviesRes.json.items.find((i) => i.title.includes('صقر الليل'));
    const movieUniverse = allMoviesRes.json.items.find((i) => i.title.includes('أسرار الكون'));
    assert.ok(movieAbtal && movieHayat && movieSaqr && movieUniverse, 'All 4 scanned movies must exist');

    // Verify automatic year and category extraction from disk paths & names
    assert.strictEqual(movieAbtal.releaseYear, 2025, 'Scanner must extract releaseYear 2025');
    assert.strictEqual(movieSaqr.releaseYear, 2024, 'Scanner must extract releaseYear 2024');
    assert.strictEqual(movieUniverse.releaseYear, 2023, 'Scanner must extract releaseYear 2023');
    assert.ok(movieSaqr.category && movieSaqr.category.includes('أكشن'), `Expected أكشن category, got ${movieSaqr.category}`);
    assert.ok(movieUniverse.category && movieUniverse.category.includes('وثائقي'), `Expected وثائقي category, got ${movieUniverse.category}`);

    // =========================================================================
    // REQ 2 & 7: Section & Subsection Scoped Search + RBAC Enforcement
    // =========================================================================
    const searchParentSec = await httpRequest({
      port,
      reqPath: `/api/search?sectionId=${articlesSectionId}&q=${encodeURIComponent('الشبكة')}`,
      headers: headersA
    });
    assert.strictEqual(searchParentSec.status, 200);
    assert.ok(searchParentSec.json.items.some((i) => i.id === art1Id), 'Parent section item must match');
    assert.ok(searchParentSec.json.items.some((i) => i.id === art2Id), 'Subsection item must match when filtering by parent section');
    assert.ok(!searchParentSec.json.items.some((i) => i.id === movieAbtal.id), 'Movie from another section must NOT appear when filtered by articlesSectionId');

    // Restricted userA querying privateSectionId directly must be denied with 403
    const searchForbiddenSec = await httpRequest({
      port,
      reqPath: `/api/search?sectionId=${privateSectionId}`,
      headers: headersA
    });
    assert.strictEqual(searchForbiddenSec.status, 403, 'Restricted userA must receive 403 for disallowed sectionId');

    // =========================================================================
    // REQ 3: Real DB Facets (Categories & Years) & Combined Filters
    // =========================================================================
    const facetsARes = await httpRequest({
      port,
      reqPath: '/api/search/facets',
      headers: headersA
    });
    assert.strictEqual(facetsARes.status, 200);
    assert.ok(facetsARes.json.years.some((y) => y.year === 2025 && y.count >= 2), 'Facets must list real year 2025');
    assert.ok(facetsARes.json.years.some((y) => y.year === 2024), 'Facets must list real year 2024');
    assert.ok(facetsARes.json.categories.some((c) => c.name === 'أكشن'), 'Facets must list real category أكشن');
    assert.ok(facetsARes.json.categories.some((c) => c.name === 'تقنية'), 'Facets must list real category تقنية');
    assert.ok(!facetsARes.json.categories.some((c) => c.name === 'سري'), 'Restricted userA facets must NOT leak private section category');

    // Filter by category + year
    const filterCatYear = await httpRequest({
      port,
      reqPath: `/api/search?category=${encodeURIComponent('أكشن')}&year=2024`,
      headers: headersA
    });
    assert.strictEqual(filterCatYear.status, 200);
    assert.strictEqual(filterCatYear.json.items.length, 1);
    assert.strictEqual(filterCatYear.json.items[0].id, movieSaqr.id);

    // Filter by year=2023
    const filterYear2023 = await httpRequest({
      port,
      reqPath: '/api/search?year=2023',
      headers: headersA
    });
    assert.strictEqual(filterYear2023.status, 200);
    assert.strictEqual(filterYear2023.json.items.length, 1);
    assert.strictEqual(filterYear2023.json.items[0].id, movieUniverse.id);

    // =========================================================================
    // REQ 6: Live Autocomplete Suggestions While Typing
    // =========================================================================
    const suggestRes = await httpRequest({
      port,
      reqPath: `/api/search/suggest?q=${encodeURIComponent('ابط')}`,
      headers: headersA
    });
    assert.strictEqual(suggestRes.status, 200);
    assert.ok(Array.isArray(suggestRes.json.suggestions), 'Suggestions array must exist');
    assert.ok(suggestRes.json.suggestions.some((s) => s.id === movieAbtal.id), 'Autocomplete must suggest أبطال الصحراء while typing ابط');
    assert.ok(!suggestRes.json.suggestions.some((s) => s.id === privItemId), 'Autocomplete must NOT leak restricted private item');

    const suggestCatRes = await httpRequest({
      port,
      reqPath: `/api/search/suggest?q=${encodeURIComponent('اكش')}`,
      headers: headersA
    });
    assert.strictEqual(suggestCatRes.status, 200);
    assert.ok(
      suggestCatRes.json.categories.some((c) => c.name.includes('أكشن')) ||
      suggestCatRes.json.suggestions.some((s) => s.id === movieSaqr.id),
      'Autocomplete must match category or movie on partial Arabic query اكش'
    );

    // =========================================================================
    // REQ 8: Favorites (Per-User Isolation, Toggle, Add, Remove, Browse, RBAC)
    // =========================================================================
    const favPrivateDenied = await httpRequest({
      port,
      method: 'POST',
      reqPath: `/api/favorites/${privItemId}`,
      headers: headersA
    });
    assert.strictEqual(favPrivateDenied.status, 403, 'UserA must get 403 when trying to favorite a disallowed section item');

    const favAdd1 = await httpRequest({
      port,
      method: 'POST',
      reqPath: `/api/favorites/${movieAbtal.id}`,
      headers: headersA
    });
    assert.strictEqual(favAdd1.status, 200);
    assert.strictEqual(favAdd1.json.isFavorite, true);

    const favToggle2 = await httpRequest({
      port,
      method: 'POST',
      reqPath: `/api/favorites/${movieSaqr.id}/toggle`,
      headers: headersA
    });
    assert.strictEqual(favToggle2.status, 200);
    assert.strictEqual(favToggle2.json.isFavorite, true);

    const favListA = await httpRequest({
      port,
      reqPath: '/api/favorites',
      headers: headersA
    });
    assert.strictEqual(favListA.status, 200);
    assert.strictEqual(favListA.json.count, 2);
    assert.ok(favListA.json.favoriteIds.includes(movieAbtal.id));
    assert.ok(favListA.json.favoriteIds.includes(movieSaqr.id));

    const browseFavA = await httpRequest({
      port,
      reqPath: '/api/library/browse?filter=favorites',
      headers: headersA
    });
    assert.strictEqual(browseFavA.status, 200);
    assert.strictEqual(browseFavA.json.items.length, 2);
    assert.ok(browseFavA.json.items.every((i) => i.isFavorite === true));

    const favListB = await httpRequest({
      port,
      reqPath: '/api/favorites',
      headers: headersB
    });
    assert.strictEqual(favListB.status, 200);
    assert.strictEqual(favListB.json.count, 0, 'UserB favorites must be isolated from UserA');

    const favDel = await httpRequest({
      port,
      method: 'DELETE',
      reqPath: `/api/favorites/${movieSaqr.id}`,
      headers: headersA
    });
    assert.strictEqual(favDel.status, 200);
    assert.strictEqual(favDel.json.isFavorite, false);

    const favListAAfter = await httpRequest({
      port,
      reqPath: '/api/favorites',
      headers: headersA
    });
    assert.strictEqual(favListAAfter.json.count, 1);
    assert.strictEqual(favListAAfter.json.items[0].id, movieAbtal.id);

    // =========================================================================
    // REQ 9 & 10: Recently Watched + Most Viewed (Real SQLite Views & Progress)
    // =========================================================================
    for (let i = 0; i < 5; i += 1) {
      const vr = await httpRequest({
        port,
        method: 'POST',
        reqPath: `/api/library/item/${movieUniverse.id}/view`,
        headers: headersA
      });
      assert.strictEqual(vr.status, 200);
    }
    for (let i = 0; i < 3; i += 1) {
      await httpRequest({
        port,
        method: 'POST',
        reqPath: `/api/library/item/${movieAbtal.id}/view`,
        headers: headersA
      });
    }
    await httpRequest({
      port,
      method: 'POST',
      reqPath: `/api/library/item/${movieHayat.id}/view`,
      headers: headersA
    });

    const prog1 = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/playback/progress',
      headers: headersA,
      body: { itemId: movieAbtal.id, positionSeconds: 420, durationSeconds: 1200, completed: false }
    });
    assert.strictEqual(prog1.status, 200);

    await new Promise((r) => setTimeout(r, 25));
    const prog2 = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/playback/progress',
      headers: headersA,
      body: { itemId: movieSaqr.id, positionSeconds: 180, durationSeconds: 900, completed: false }
    });
    assert.strictEqual(prog2.status, 200);

    const recentA = await httpRequest({
      port,
      reqPath: '/api/recent-watched',
      headers: headersA
    });
    assert.strictEqual(recentA.status, 200);
    assert.ok(recentA.json.items.length >= 2, 'Recently watched must contain watched items');
    assert.strictEqual(recentA.json.items[0].id, movieSaqr.id, 'Most recently watched item must appear first');
    assert.ok(recentA.json.items[0].resumeProgress && recentA.json.items[0].resumeProgress.positionSeconds === 180);

    const recentB = await httpRequest({
      port,
      reqPath: '/api/recent-watched',
      headers: headersB
    });
    assert.strictEqual(recentB.status, 200);
    assert.strictEqual(recentB.json.items.length, 0, 'UserB recent watched must be isolated from UserA');

    const delRecentOne = await httpRequest({
      port,
      method: 'DELETE',
      reqPath: `/api/recent-watched/${movieSaqr.id}`,
      headers: headersA
    });
    assert.strictEqual(delRecentOne.status, 200);
    const recentAAfterDel = await httpRequest({
      port,
      reqPath: '/api/recent-watched',
      headers: headersA
    });
    assert.ok(!recentAAfterDel.json.items.some((i) => i.id === movieSaqr.id), 'Removed item must disappear from recent watched');

    const mostViewedA = await httpRequest({
      port,
      reqPath: '/api/most-viewed',
      headers: headersA
    });
    assert.strictEqual(mostViewedA.status, 200);
    assert.ok(mostViewedA.json.items.length >= 3);
    assert.strictEqual(mostViewedA.json.items[0].id, movieUniverse.id, 'Item with 5 views must rank #1 in most viewed');
    assert.strictEqual(mostViewedA.json.items[1].id, movieAbtal.id, 'Item with 3 views must rank #2 in most viewed');
    assert.strictEqual(mostViewedA.json.items[2].id, movieHayat.id, 'Item with 1 view must rank #3 in most viewed');

    const rootBrowseA = await httpRequest({
      port,
      reqPath: '/api/library/browse',
      headers: headersA
    });
    assert.strictEqual(rootBrowseA.status, 200);
    assert.ok(Array.isArray(rootBrowseA.json.recentlyWatched) && rootBrowseA.json.recentlyWatched.length >= 1);
    assert.ok(
      Array.isArray(rootBrowseA.json.mostViewed)
      && rootBrowseA.json.mostViewed.length >= 1
      && rootBrowseA.json.mostViewed.length <= 4,
      'Home mostViewed showcase must contain 1..4 sections/series folders'
    );
    assert.ok(
      rootBrowseA.json.mostViewed.every((c) => c.kind === 'section' || c.type === 'folder'),
      'Home mostViewed showcase must exclude individual movies and episodes'
    );
    assert.strictEqual(
      rootBrowseA.json.mostViewed[0].kind,
      'section',
      'Top Home mostViewed card must be the movies section rolled up from its items'
    );
    assert.strictEqual(
      rootBrowseA.json.mostViewed[0].id,
      moviesSectionId,
      'Movies section with 9 aggregated views must rank #1 in Home mostViewed'
    );
    assert.ok(
      Number(rootBrowseA.json.mostViewed[0].views || 0) >= 9,
      'Movies section aggregated views must include child movie views (>= 9)'
    );

    // =========================================================================
    // REQ 11: Sorting Results by Name, Date, Views, and Year
    // =========================================================================
    const sortByViews = await httpRequest({
      port,
      reqPath: `/api/search?sectionId=${moviesSectionId}&sort=views`,
      headers: headersA
    });
    assert.strictEqual(sortByViews.json.items[0].id, movieUniverse.id, 'sort=views must put highest-viewed movie first');

    const sortByYear = await httpRequest({
      port,
      reqPath: `/api/search?sectionId=${moviesSectionId}&sort=year`,
      headers: headersA
    });
    assert.strictEqual(sortByYear.json.items[0].releaseYear, 2025, 'sort=year must put 2025 movies first');
    assert.strictEqual(sortByYear.json.items[sortByYear.json.items.length - 1].releaseYear, 2023, 'sort=year must put 2023 movie last');

    const sortByNameAsc = await httpRequest({
      port,
      reqPath: `/api/search?sectionId=${moviesSectionId}&sort=name`,
      headers: headersA
    });
    const sortByNameDesc = await httpRequest({
      port,
      reqPath: `/api/search?sectionId=${moviesSectionId}&sort=name_desc`,
      headers: headersA
    });
    assert.strictEqual(sortByNameAsc.json.items.length, 4);
    assert.strictEqual(sortByNameDesc.json.items.length, 4);
    assert.strictEqual(
      sortByNameAsc.json.items[0].id,
      sortByNameDesc.json.items[sortByNameDesc.json.items.length - 1].id,
      'sort=name and sort=name_desc must be exact inverses'
    );

    const sortByDate = await httpRequest({
      port,
      reqPath: `/api/search?sectionId=${moviesSectionId}&sort=date`,
      headers: headersA
    });
    assert.strictEqual(sortByDate.status, 200);
    assert.strictEqual(sortByDate.json.items.length, 4);

    // =========================================================================
    // REQ 12: Large-Library Performance Benchmark (1,200+ Real SQLite Items)
    // =========================================================================
    await instance.close();
    instance = null;

    // Bulk-insert 1,200 real Arabic items directly into SQLite
    const bulkDb = await createDatabase(tmpDbPath, wasmPath);
    const categoriesPool = ['أكشن', 'دراما', 'كوميدي', 'وثائقي', 'خيال علمي', 'تاريخي'];
    const yearsPool = [2019, 2020, 2021, 2022, 2023, 2024, 2025];
    const nowIso = new Date().toISOString();

    const insertStmt = bulkDb.prepare(`
      INSERT INTO library_items (
        section_id, source_type, item_type, title, description,
        category, release_year, views, is_featured, is_hidden, first_seen_at, updated_at
      ) VALUES (?, 'manual', 'video', ?, ?, ?, ?, ?, 0, 0, ?, ?)
    `);
    bulkDb.transaction(() => {
      for (let idx = 1; idx <= 1200; idx += 1) {
        const cat = categoriesPool[idx % categoriesPool.length];
        const yr = yearsPool[idx % yearsPool.length];
        const specialMarker = idx === 987 ? ' فرسان النجوم الذهبية' : '';
        const title = `فيلم المغامرة الكبرى رقم ${idx}${specialMarker} (${yr})`;
        const desc = `قصة عربية مميزة من تصنيف ${cat} لعام ${yr} في مكتبة الكامل المحلية`;
        insertStmt.run(moviesSectionId, title, desc, cat, yr, idx % 40, nowIso, nowIso);
      }
    })();
    bulkDb.close();

    // Restart server — verify persistence of favorites & watch history + automatic search reindex
    instance = await startServer(startOptions());
    const port2 = instance.port;

    // Trigger explicit admin reindex endpoint on 1,200+ items
    const reindexRes = await httpRequest({
      port: port2,
      method: 'POST',
      reqPath: '/api/admin/search/reindex',
      headers: adminHeaders
    });
    assert.strictEqual(reindexRes.status, 200, `Reindex failed: ${reindexRes.body}`);
    assert.ok(reindexRes.json.indexedCount >= 1207, `Expected >= 1207 indexed items, got ${reindexRes.json.indexedCount}`);

    // Verify persistence across restart for favorites & recent watched
    const favAfterRestart = await httpRequest({
      port: port2,
      reqPath: '/api/favorites',
      headers: headersA
    });
    assert.strictEqual(favAfterRestart.status, 200);
    assert.strictEqual(favAfterRestart.json.count, 1, 'Favorites must persist across server restart');
    assert.strictEqual(favAfterRestart.json.items[0].id, movieAbtal.id);

    const recentAfterRestart = await httpRequest({
      port: port2,
      reqPath: '/api/recent-watched',
      headers: headersA
    });
    assert.strictEqual(recentAfterRestart.status, 200);
    assert.ok(recentAfterRestart.json.items.some((i) => i.id === movieAbtal.id), 'Recent watched must persist across server restart');

    // Cold indexed Arabic search across 1,200+ items for needle #987
    const t0 = Date.now();
    const bigSearchCold = await httpRequest({
      port: port2,
      reqPath: `/api/search?q=${encodeURIComponent('فرسان النجوم الذهبيه')}&category=${encodeURIComponent('وثائقي')}`,
      headers: headersA
    });
    const coldMs = Date.now() - t0;
    assert.strictEqual(bigSearchCold.status, 200);
    assert.strictEqual(bigSearchCold.json.items.length, 1, 'Needle item #987 must be found accurately among 1,200+ items');
    assert.ok(bigSearchCold.json.items[0].title.includes('987'));
    assert.ok(coldMs < 500, `Cold indexed search across 1,200+ items took too long: ${coldMs}ms`);

    // Cached repeat query must hit cache
    const bigSearchCached = await httpRequest({
      port: port2,
      reqPath: `/api/search?q=${encodeURIComponent('فرسان النجوم الذهبيه')}&category=${encodeURIComponent('وثائقي')}`,
      headers: headersA
    });
    assert.strictEqual(bigSearchCached.status, 200);
    assert.strictEqual(bigSearchCached.json.fromCache, true, 'Repeat search query must be served from LRU search cache');

    // Autocomplete latency test on 1,200+ items
    const ts0 = Date.now();
    const bigSuggest = await httpRequest({
      port: port2,
      reqPath: `/api/search/suggest?q=${encodeURIComponent('فرسان')}`,
      headers: headersA
    });
    const suggestMs = Date.now() - ts0;
    assert.strictEqual(bigSuggest.status, 200);
    assert.ok(bigSuggest.json.suggestions.some((s) => s.title.includes('987')));
    assert.ok(suggestMs < 350, `Autocomplete on 1,200+ items took too long: ${suggestMs}ms`);

    console.log(
      `✅ Phase 9 Search, Categories, Favorites & Performance tests passed! ` +
      `(1,207 real DB items indexed; cold search: ${bigSearchCold.json.elapsedMs}ms, HTTP: ${coldMs}ms; suggest: ${suggestMs}ms)`
    );
  } finally {
    if (instance) {
      try { await instance.close(); } catch (_e) {}
    }
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_e) {}
  }
}

runPhase9Tests().catch((err) => {
  console.error('❌ Phase 9 test failed:', err);
  process.exit(1);
});
