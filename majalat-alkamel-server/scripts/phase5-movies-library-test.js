'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const { startServer } = require('../server');

function httpRequest({ port, method = 'GET', reqPath, headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const payload = body !== null && typeof body === 'object' && !Buffer.isBuffer(body)
      ? Buffer.from(JSON.stringify(body), 'utf8')
      : body;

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

function listAllFilesRecursive(dirPath, out = []) {
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  for (const ent of entries) {
    const full = path.join(dirPath, ent.name);
    if (ent.isDirectory()) {
      listAllFilesRecursive(full, out);
    } else if (ent.isFile()) {
      out.push({ path: full, size: fs.statSync(full).size });
    }
  }
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

const { createSafeTestTempDir } = require('./test-tmp');

async function runPhase5Tests() {
  const tmpDir = createSafeTestTempDir('alkamel-phase5-');
  const tmpDbPath = path.join(tmpDir, 'magazine.db');
  const tmpBackupsDir = path.join(tmpDir, 'backups');
  const moviesRoot = path.join(tmpDir, 'افلام');
  const arabic2025Dir = path.join(moviesRoot, 'افلام عربي', '2025 عربي');
  const foreignDir = path.join(moviesRoot, 'افلام اجنبي');

  const movie1Dir = path.join(arabic2025Dir, 'فيلم 6 ايام 2025');
  const movie2Dir = path.join(arabic2025Dir, 'فيلم الاختيار 3');
  const movie3Dir = path.join(foreignDir, 'فيلم اجنبي 2025');
  const movie3SubsDir = path.join(movie3Dir, 'Subs');
  const missingScanDir = path.join(tmpDir, 'مسار_غير_موجود_للاختبار');

  fs.mkdirSync(movie1Dir, { recursive: true });
  fs.mkdirSync(movie2Dir, { recursive: true });
  fs.mkdirSync(movie3SubsDir, { recursive: true });

  // Movie 1: Multiple videos, subtitles (.srt + .ass), and images (poster ad + still), completely unmatched names
  const m1MainVideo = path.join(movie1Dir, 'release_1080p_copy.mp4');
  const m1SampleVideo = path.join(movie1Dir, 'sample_trailer_clip.mkv');
  const m1SrtSub = path.join(movie1Dir, 'ar_translation_v1.srt');
  const m1AssSub = path.join(movie1Dir, 'styled_track_v2.ass');
  const m1AdPoster = path.join(movie1Dir, 'اعلان_الفيلم.webp');
  const m1AltImage = path.join(movie1Dir, 'scene_frame_01.jpg');

  fs.writeFileSync(m1MainVideo, Buffer.alloc(4096, 0x41));
  fs.writeFileSync(m1SampleVideo, Buffer.alloc(512, 0x42));
  fs.writeFileSync(
    m1SrtSub,
    '1\r\n00:00:01,000 --> 00:00:04,500\r\nمرحباً بكم في مجلة الكامل\r\n\r\n2\r\n00:00:05,000 --> 00:00:08,000\r\nتجربة الترجمة العربية التلقائية\r\n',
    'utf8'
  );
  fs.writeFileSync(
    m1AssSub,
    '[Script Info]\nTitle: Test\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:02.10,0:00:06.50,Default,,0,0,0,,{\\i1}نص ترجمة ASS{\\i0}\\Nالسطر الثاني\n',
    'utf8'
  );
  fs.writeFileSync(m1AdPoster, Buffer.from('RIFF\x18\x00\x00\x00WEBPfake_poster_bytes'));
  fs.writeFileSync(m1AltImage, Buffer.from('\xff\xd8\xff\xe0fake_jpeg_bytes'));

  // Movie 2: AVI + SUB + PNG with unmatched names
  fs.writeFileSync(path.join(movie2Dir, 'hd_copy_final.avi'), Buffer.alloc(2048, 0x43));
  fs.writeFileSync(path.join(movie2Dir, 'subtitle_track.sub'), '{25}{100}ترجمة بصيغة SUB|السطر الثاني\n', 'utf8');
  fs.writeFileSync(path.join(movie2Dir, 'cover_artwork.png'), Buffer.from('\x89PNG\r\n\x1a\nfake_png'));

  // Movie 3 (under parent moviesRoot/افلام اجنبي): MOV + nested Subs/*.ssa + JPEG
  fs.writeFileSync(path.join(movie3Dir, 'foreign_master.mov'), Buffer.alloc(3072, 0x44));
  fs.writeFileSync(
    path.join(movie3SubsDir, 'ar_nested.ssa'),
    '[Events]\nDialogue: 0,0:00:03.00,0:00:07.25,Default,,0,0,0,,ترجمة SSA من مجلد Subs\n',
    'utf8'
  );
  fs.writeFileSync(path.join(movie3Dir, 'poster_main.jpeg'), Buffer.from('\xff\xd8\xff\xe0fake_jpeg_2'));

  const diskSnapshotBefore = listAllFilesRecursive(moviesRoot);

  const adminPassword = `P5-${crypto.randomBytes(6).toString('hex')}`;
  let instance = null;

  try {
    instance = await startServer({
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
    const port = instance.port;

    // 1. Setup admin account
    const setupRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/admin/auth/setup',
      headers: { 'X-Requested-With': 'XMLHttpRequest' },
      body: { username: 'moviesadmin', displayName: 'مدير المكتبة', password: adminPassword, remember: true }
    });
    assert.strictEqual(setupRes.status, 201, `Setup failed: ${setupRes.body}`);
    const adminCookie = extractCookiePair(setupRes.headers['set-cookie'], 'alkamel_admin_sid');
    assert.ok(adminCookie, 'Missing admin session cookie');
    const authHeaders = { Cookie: adminCookie, 'X-Requested-With': 'XMLHttpRequest' };

    // 2. Verify default Windows H:\ paths are pre-configured with ZERO fake movies
    const initialSectionsRes = await httpRequest({ port, reqPath: '/api/admin/sections?all=1', headers: authHeaders });
    assert.strictEqual(initialSectionsRes.status, 200);
    const allInitSections = initialSectionsRes.json.sections || [];
    const mainMoviesSec = allInitSections.find((s) => s.title === 'أفلام' && !s.parentId);
    assert.ok(mainMoviesSec, 'Default main section "أفلام" must exist');
    assert.ok(
      (mainMoviesSec.scanPaths || []).includes('H:\\افلام'),
      `Expected H:\\افلام on main section, got: ${JSON.stringify(mainMoviesSec.scanPaths)}`
    );

    const ar2025Sec = allInitSections.find((s) => s.parentId === mainMoviesSec.id && s.title === 'أفلام عربي 2025');
    assert.ok(ar2025Sec, 'Default subsection "أفلام عربي 2025" must exist');
    assert.ok(
      (ar2025Sec.scanPaths || []).includes('H:\\افلام\\افلام عربي\\2025 عربي'),
      `Expected H:\\افلام\\افلام عربي\\2025 عربي on subsection, got: ${JSON.stringify(ar2025Sec.scanPaths)}`
    );

    const initMoviesRes = await httpRequest({ port, reqPath: '/api/admin/items?type=movie', headers: authHeaders });
    assert.strictEqual(initMoviesRes.status, 200);
    assert.strictEqual((initMoviesRes.json.items || []).length, 0, 'Database must NOT contain any fake/mock movies');

    const initMainSecItems = await httpRequest({ port, reqPath: `/api/admin/items?sectionId=${mainMoviesSec.id}`, headers: authHeaders });
    const initArSecItems = await httpRequest({ port, reqPath: `/api/admin/items?sectionId=${ar2025Sec.id}`, headers: authHeaders });
    assert.strictEqual((initMainSecItems.json.items || []).length, 0, 'Main movies section must contain 0 fake entries');
    assert.strictEqual((initArSecItems.json.items || []).length, 0, 'Arabic 2025 section must contain 0 fake entries');

    // 3. Trigger sync while H:\ is not mounted -> verify error logged cleanly without crashing
    const offlineSync = await httpRequest({ port, method: 'POST', reqPath: '/api/admin/server/sync-all', headers: authHeaders });
    assert.strictEqual(offlineSync.status, 200);
    const offlineErrorsRes = await httpRequest({ port, reqPath: '/api/admin/scan-errors', headers: authHeaders });
    assert.strictEqual(offlineErrorsRes.status, 200);
    assert.ok(
      (offlineErrorsRes.json.errors || []).length >= 1,
      'Unavailable Windows drive path should be recorded in scan_errors'
    );

    // 4. Point the two sections to our isolated real-structure temp directories + one nonexistent path to verify error logging
    const updMain = await httpRequest({
      port,
      method: 'PUT',
      reqPath: `/api/admin/sections/${mainMoviesSec.id}`,
      headers: authHeaders,
      body: {
        name: mainMoviesSec.title,
        sectionType: 'movies',
        contentMode: 'both',
        scanPaths: [moviesRoot, missingScanDir],
        autoScanEnabled: true,
        allowDownloads: true,
        isHidden: false
      }
    });
    assert.strictEqual(updMain.status, 200, `Update main section failed: ${updMain.body}`);

    const updAr2025 = await httpRequest({
      port,
      method: 'PUT',
      reqPath: `/api/admin/sections/${ar2025Sec.id}`,
      headers: authHeaders,
      body: {
        name: ar2025Sec.title,
        sectionType: 'movies',
        contentMode: 'both',
        scanPaths: [arabic2025Dir],
        autoScanEnabled: true,
        allowDownloads: true,
        isHidden: false
      }
    });
    assert.strictEqual(updAr2025.status, 200, `Update ar2025 section failed: ${updAr2025.body}`);

    // 5. Run global sync TWICE to verify zero duplicate movies across overlapping parent/child roots and repeated scans
    const sync1 = await httpRequest({ port, method: 'POST', reqPath: '/api/admin/server/sync-all', headers: authHeaders });
    assert.strictEqual(sync1.status, 200);
    assert.strictEqual(sync1.json.summary.moviesIndexed, 3, `Expected exactly 3 unique movies, got: ${JSON.stringify(sync1.json.summary)}`);

    const sync2 = await httpRequest({ port, method: 'POST', reqPath: '/api/admin/server/sync-all', headers: authHeaders });
    assert.strictEqual(sync2.status, 200);
    assert.strictEqual(sync2.json.summary.moviesIndexed, 3, 'Re-scanning must not duplicate movies');

    // Verify all 3 movies exist once in DB
    const itemsRes = await httpRequest({ port, reqPath: '/api/admin/items?type=movie', headers: authHeaders });
    assert.strictEqual(itemsRes.status, 200);
    const movies = itemsRes.json.items || [];
    assert.strictEqual(movies.length, 3, `Expected 3 unique movie items in DB, found ${movies.length}`);

    const m1 = movies.find((m) => m.title === 'فيلم 6 ايام 2025');
    const m2 = movies.find((m) => m.title === 'فيلم الاختيار 3');
    const m3 = movies.find((m) => m.title === 'فيلم اجنبي 2025');
    assert.ok(m1 && m2 && m3, 'Each movie folder must be indexed with its folder name as default title');
    assert.strictEqual(m1.sectionId, ar2025Sec.id, 'Arabic 2025 movie must belong exclusively to child section (no duplicate in parent)');
    assert.strictEqual(m2.sectionId, ar2025Sec.id, 'Arabic 2025 movie 2 must belong exclusively to child section');
    assert.strictEqual(m3.sectionId, mainMoviesSec.id, 'Foreign movie under parent moviesRoot must belong to main section');

    // 6. Verify extension-only recognition (unmatched filenames), poster-ad selection, and multi-asset metadata
    assert.strictEqual(m1.movieAssets.videos.length, 2, 'Movie 1 must detect both .mp4 and .mkv');
    assert.strictEqual(m1.movieAssets.subtitles.length, 2, 'Movie 1 must detect both .srt and .ass');
    assert.strictEqual(m1.movieAssets.images.length, 2, 'Movie 1 must detect both .webp and .jpg');

    const selectedVid1 = m1.movieAssets.videos.find((v) => v.selected);
    assert.strictEqual(selectedVid1.name, 'release_1080p_copy.mp4', 'Must prefer full movie over sample clip');
    const selectedPoster1 = m1.movieAssets.images.find((im) => im.selected);
    assert.strictEqual(selectedPoster1.name, 'اعلان_الفيلم.webp', 'Must select advertisement/poster image as default cover');

    assert.strictEqual(m2.movieAssets.videos[0].ext, '.avi');
    assert.strictEqual(m2.movieAssets.subtitles[0].ext, '.sub');
    assert.strictEqual(m2.movieAssets.images[0].ext, '.png');

    assert.strictEqual(m3.movieAssets.videos[0].ext, '.mov');
    assert.strictEqual(m3.movieAssets.subtitles[0].ext, '.ssa');
    assert.strictEqual(m3.movieAssets.images[0].ext, '.jpeg');

    // 7. Verify HTTP Range video streaming, WebVTT subtitle conversion, raw subtitle download, and image endpoints
    const rangeRes = await httpRequest({
      port,
      reqPath: `/api/movie/${m1.id}/video/0`,
      headers: { Range: 'bytes=0-1023' }
    });
    assert.strictEqual(rangeRes.status, 206, `Expected 206 Partial Content, got ${rangeRes.status}`);
    assert.strictEqual(rangeRes.raw.length, 1024);
    assert.ok(String(rangeRes.headers['content-range'] || '').startsWith('bytes 0-1023/'));

    const srtToVtt = await httpRequest({ port, reqPath: `/api/movie/${m1.id}/subtitle/0` });
    assert.strictEqual(srtToVtt.status, 200);
    assert.ok(String(srtToVtt.headers['content-type'] || '').includes('text/vtt'));
    assert.ok(srtToVtt.body.startsWith('WEBVTT'));
    assert.ok(srtToVtt.body.includes('مرحباً بكم في مجلة الكامل'), 'Arabic SRT text must survive WebVTT conversion');

    const rawSub = await httpRequest({ port, reqPath: `/api/movie/${m1.id}/subtitle/0?raw=1` });
    assert.strictEqual(rawSub.status, 200);
    assert.ok(rawSub.body.includes('00:00:01,000 --> 00:00:04,500'));

    const assToVtt = await httpRequest({ port, reqPath: `/api/movie/${m1.id}/subtitle/1` });
    assert.strictEqual(assToVtt.status, 200);
    assert.ok(assToVtt.body.startsWith('WEBVTT'));
    assert.ok(assToVtt.body.includes('نص ترجمة ASS'), 'ASS subtitle must convert cleanly to WebVTT');

    const subToVtt = await httpRequest({ port, reqPath: `/api/movie/${m2.id}/subtitle/0` });
    assert.strictEqual(subToVtt.status, 200);
    assert.ok(subToVtt.body.includes('ترجمة بصيغة SUB'), 'MicroDVD .sub must convert cleanly to WebVTT');

    const ssaToVtt = await httpRequest({ port, reqPath: `/api/movie/${m3.id}/subtitle/0` });
    assert.strictEqual(ssaToVtt.status, 200);
    assert.ok(ssaToVtt.body.includes('ترجمة SSA من مجلد Subs'), 'Nested Subs/*.ssa must convert cleanly to WebVTT');

    const posterRes = await httpRequest({ port, reqPath: `/api/item-poster/${m1.id}` });
    assert.strictEqual(posterRes.status, 200);
    assert.ok(String(posterRes.headers['content-type'] || '').includes('webp'));

    const imgAltRes = await httpRequest({ port, reqPath: `/api/movie/${m1.id}/image/1` });
    assert.strictEqual(imgAltRes.status, 200);

    // 8. Verify unreadable/missing folder scan error was logged
    const scanErrRes = await httpRequest({ port, reqPath: '/api/admin/scan-errors', headers: authHeaders });
    assert.strictEqual(scanErrRes.status, 200);
    const hasMissingPathErr = (scanErrRes.json.errors || []).some(
      (e) => String(e.target_path || '').includes('مسار_غير_موجود_للاختبار')
    );
    assert.ok(hasMissingPathErr, 'Missing/unreadable folder path must be logged in scan_errors');

    // 9. Admin custom title + multi-file selections must persist across re-scans
    const altVideo = m1.movieAssets.videos.find((v) => v.name === 'sample_trailer_clip.mkv');
    const altSub = m1.movieAssets.subtitles.find((s) => s.name === 'styled_track_v2.ass');
    const altPoster = m1.movieAssets.images.find((im) => im.name === 'scene_frame_01.jpg');

    const editRes = await httpRequest({
      port,
      method: 'PUT',
      reqPath: `/api/admin/items/${m1.id}`,
      headers: authHeaders,
      body: {
        customTitle: 'فيلم 6 أيام — نسخة الإدارة المعدّلة',
        selectedVideoPath: altVideo.path,
        selectedSubtitlePath: altSub.path,
        selectedPosterPath: altPoster.path
      }
    });
    assert.strictEqual(editRes.status, 200, `Edit movie failed: ${editRes.body}`);

    // Re-scan after admin edits
    const sync3 = await httpRequest({ port, method: 'POST', reqPath: '/api/admin/server/sync-all', headers: authHeaders });
    assert.strictEqual(sync3.status, 200);

    const reloadedM1 = await httpRequest({ port, reqPath: `/api/library/item/${m1.id}` });
    assert.strictEqual(reloadedM1.status, 200);
    assert.strictEqual(reloadedM1.json.item.title, 'فيلم 6 أيام — نسخة الإدارة المعدّلة', 'Custom title must persist across re-scans');
    assert.strictEqual(reloadedM1.json.item.selectedVideoPath, altVideo.path, 'Selected video must persist across re-scans');
    assert.strictEqual(reloadedM1.json.item.selectedSubtitlePath, altSub.path, 'Selected subtitle must persist across re-scans');
    assert.strictEqual(reloadedM1.json.item.selectedPosterPath, altPoster.path, 'Selected poster must persist across re-scans');

    // Verify search returns unique results (no duplicates)
    const searchRes = await httpRequest({ port, reqPath: `/api/library/browse?q=${encodeURIComponent('6 أيام')}` });
    assert.strictEqual(searchRes.status, 200);
    assert.strictEqual((searchRes.json.items || []).length, 1, 'Search must return exactly 1 unique movie entry');

    // 10. Safety check: deleting an item from DB index + scanning must NEVER delete original files on disk
    const delIdxRes = await httpRequest({ port, method: 'DELETE', reqPath: `/api/admin/items/${m2.id}`, headers: authHeaders });
    assert.strictEqual(delIdxRes.status, 200);

    const diskSnapshotAfter = listAllFilesRecursive(moviesRoot);
    assert.deepStrictEqual(
      diskSnapshotAfter,
      diskSnapshotBefore,
      'CRITICAL: Scanning or index operations must NEVER modify or delete any original disk file'
    );

    console.log('✓ Phase 5 automatic movies library tests passed (all 15 requirements verified)');
  } finally {
    if (instance) {
      await instance.close();
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

runPhase5Tests().catch((err) => {
  console.error('✗ Phase 5 tests failed:', err);
  process.exit(1);
});
