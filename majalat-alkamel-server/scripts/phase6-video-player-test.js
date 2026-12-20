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

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

const { createSafeTestTempDir } = require('./test-tmp');

async function runPhase6Tests() {
  const tmpDir = createSafeTestTempDir('alkamel-phase6-');
  const tmpDbPath = path.join(tmpDir, 'magazine.db');
  const tmpBackupsDir = path.join(tmpDir, 'backups');
  const moviesDir = path.join(tmpDir, 'movies_phase6');

  const m1Dir = path.join(moviesDir, 'فيلم أول 2025');
  const m2Dir = path.join(moviesDir, 'فيلم ثاني 2025');
  const m3Dir = path.join(moviesDir, 'فيلم ثالث 2025');

  fs.mkdirSync(m1Dir, { recursive: true });
  fs.mkdirSync(m2Dir, { recursive: true });
  fs.mkdirSync(m3Dir, { recursive: true });

  // Movie 1: MP4 (1080p WEB-DL) + WebM (720p) + SRT + VTT + ASS + poster
  const m1Mp4 = path.join(m1Dir, 'movie_1080p_webdl.mp4');
  const m1Webm = path.join(m1Dir, 'movie_720p.webm');
  const m1Srt = path.join(m1Dir, 'sub_ar.srt');
  const m1Vtt = path.join(m1Dir, 'sub_en.vtt');
  const m1Ass = path.join(m1Dir, 'sub_styled.ass');
  const m1Poster = path.join(m1Dir, 'poster.jpg');

  fs.writeFileSync(m1Mp4, Buffer.alloc(8192, 0x31));
  fs.writeFileSync(m1Webm, Buffer.alloc(4096, 0x32));
  fs.writeFileSync(
    m1Srt,
    '1\r\n00:00:01,250 --> 00:00:04,750\r\nمرحباً في مشغل مجلة الكامل\r\n\r\n2\r\n00:00:05,000 --> 00:00:09,000\r\nاختبار تحويل SRT دون تعديل الأصل\r\n',
    'utf8'
  );
  fs.writeFileSync(
    m1Vtt,
    'WEBVTT\n\n00:00:02.000 --> 00:00:05.500\nEnglish WebVTT track\n',
    'utf8'
  );
  fs.writeFileSync(
    m1Ass,
    '[Script Info]\nTitle: Phase6\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:03.00,0:00:07.50,Default,,0,0,0,,{\\b1}ترجمة ASS تجريبية{\\b0}\\Nسطر ثان\n',
    'utf8'
  );
  fs.writeFileSync(m1Poster, Buffer.from('\xff\xd8\xff\xe0fake_poster_1'));

  // Movie 2 & Movie 3 for Prev/Next navigation
  fs.writeFileSync(path.join(m2Dir, 'second_720p.mp4'), Buffer.alloc(4096, 0x33));
  fs.writeFileSync(path.join(m2Dir, 'cover.png'), Buffer.from('\x89PNG\r\n\x1a\nfake_png_2'));
  fs.writeFileSync(path.join(m3Dir, 'third.mp4'), Buffer.alloc(4096, 0x34));
  fs.writeFileSync(path.join(m3Dir, 'poster.webp'), Buffer.from('RIFF\x18\x00\x00\x00WEBPfake_3'));

  const srtBeforeHash = sha256File(m1Srt);
  const vttBeforeHash = sha256File(m1Vtt);
  const assBeforeHash = sha256File(m1Ass);
  const srtBeforeMtime = fs.statSync(m1Srt).mtimeMs;
  const assBeforeMtime = fs.statSync(m1Ass).mtimeMs;

  const adminPassword = `P6-${crypto.randomBytes(6).toString('hex')}`;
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
    let port = instance.port;

    // 1. Setup admin & configure movies section
    const setupRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/admin/auth/setup',
      headers: { 'X-Requested-With': 'XMLHttpRequest' },
      body: { username: 'playeradmin', displayName: 'مدير المشغل', password: adminPassword, remember: true }
    });
    assert.strictEqual(setupRes.status, 201, `Setup failed: ${setupRes.body}`);
    const adminCookie = extractCookiePair(setupRes.headers['set-cookie'], 'alkamel_admin_sid');
    assert.ok(adminCookie, 'Missing admin session cookie');
    const authHeaders = { Cookie: adminCookie, 'X-Requested-With': 'XMLHttpRequest' };

    const secRes = await httpRequest({ port, reqPath: '/api/admin/sections?all=1', headers: authHeaders });
    const mainMoviesSec = (secRes.json.sections || []).find((s) => s.title === 'أفلام' && !s.parentId);
    const ar2025Sec = (secRes.json.sections || []).find((s) => s.parentId === mainMoviesSec.id);
    assert.ok(mainMoviesSec && ar2025Sec, 'Default movie sections must exist');

    // Point ar2025Sec to isolated Phase 6 folder and clear mainMoviesSec scanPaths so only our 3 test movies index
    await httpRequest({
      port,
      method: 'PUT',
      reqPath: `/api/admin/sections/${mainMoviesSec.id}`,
      headers: authHeaders,
      body: {
        name: mainMoviesSec.title,
        sectionType: 'movies',
        contentMode: 'both',
        scanPaths: [],
        autoScanEnabled: false,
        allowDownloads: true,
        isHidden: false
      }
    });
    const updAr = await httpRequest({
      port,
      method: 'PUT',
      reqPath: `/api/admin/sections/${ar2025Sec.id}`,
      headers: authHeaders,
      body: {
        name: ar2025Sec.title,
        sectionType: 'movies',
        contentMode: 'both',
        scanPaths: [moviesDir],
        autoScanEnabled: true,
        allowDownloads: true,
        isHidden: false
      }
    });
    assert.strictEqual(updAr.status, 200);

    const syncRes = await httpRequest({ port, method: 'POST', reqPath: '/api/admin/server/sync-all', headers: authHeaders });
    assert.strictEqual(syncRes.status, 200);
    assert.strictEqual(syncRes.json.summary.moviesIndexed, 3, `Expected 3 indexed movies, got: ${JSON.stringify(syncRes.json.summary)}`);

    // Browse section to obtain exact visual order for Prev/Next verification
    const browseRes = await httpRequest({ port, reqPath: `/api/library/browse?sectionId=${ar2025Sec.id}` });
    assert.strictEqual(browseRes.status, 200);
    const orderedItems = browseRes.json.items || [];
    assert.strictEqual(orderedItems.length, 3, 'Expected 3 movies in section');

    const movie1 = orderedItems.find((it) => it.title === 'فيلم أول 2025');
    assert.ok(movie1, 'Movie 1 must exist');

    // 2. Verify Quality labels + MP4/WebM MIME types + HTTP Range Requests (206 & 416)
    const detail1 = await httpRequest({ port, reqPath: `/api/library/item/${movie1.id}` });
    assert.strictEqual(detail1.status, 200);
    assert.strictEqual(detail1.json.sectionName, ar2025Sec.title);

    const videos = detail1.json.item.movieAssets.videos;
    assert.strictEqual(videos.length, 2, 'Movie 1 must expose 2 quality/version copies');
    const mp4Entry = videos.find((v) => v.ext === '.mp4');
    const webmEntry = videos.find((v) => v.ext === '.webm');
    assert.ok(mp4Entry && webmEntry, 'Both MP4 and WebM copies must be listed');
    assert.strictEqual(mp4Entry.browserFriendly, true);
    assert.strictEqual(webmEntry.browserFriendly, true);
    assert.ok(mp4Entry.qualityLabel.includes('1080p'), `Expected 1080p quality label, got: ${mp4Entry.qualityLabel}`);
    assert.ok(webmEntry.qualityLabel.includes('720p'), `Expected 720p quality label, got: ${webmEntry.qualityLabel}`);

    const mp4Range = await httpRequest({
      port,
      reqPath: mp4Entry.streamUrl,
      headers: { Range: 'bytes=0-1023' }
    });
    assert.strictEqual(mp4Range.status, 206, `Expected 206 for MP4 Range, got ${mp4Range.status}`);
    assert.strictEqual(mp4Range.headers['accept-ranges'], 'bytes');
    assert.ok(String(mp4Range.headers['content-type'] || '').includes('video/mp4'));
    assert.strictEqual(mp4Range.headers['content-range'], 'bytes 0-1023/8192');
    assert.strictEqual(mp4Range.raw.length, 1024);

    const webmRange = await httpRequest({
      port,
      reqPath: webmEntry.streamUrl,
      headers: { Range: 'bytes=512-1535' }
    });
    assert.strictEqual(webmRange.status, 206, `Expected 206 for WebM Range, got ${webmRange.status}`);
    assert.strictEqual(webmRange.headers['accept-ranges'], 'bytes');
    assert.ok(String(webmRange.headers['content-type'] || '').includes('video/webm'));
    assert.strictEqual(webmRange.headers['content-range'], 'bytes 512-1535/4096');
    assert.strictEqual(webmRange.raw.length, 1024);

    const badRange = await httpRequest({
      port,
      reqPath: mp4Entry.streamUrl,
      headers: { Range: 'bytes=999999-1000000' }
    });
    assert.strictEqual(badRange.status, 416, `Expected 416 for out-of-bounds range, got ${badRange.status}`);

    // 3. Verify SRT, VTT, ASS conversion to WebVTT without modifying original disk files
    const subs = detail1.json.item.movieAssets.subtitles;
    assert.strictEqual(subs.length, 3, 'Expected 3 subtitles (SRT, VTT, ASS)');

    const srtSub = subs.find((s) => s.ext === '.srt');
    const vttSub = subs.find((s) => s.ext === '.vtt');
    const assSub = subs.find((s) => s.ext === '.ass');
    assert.ok(srtSub && vttSub && assSub, 'SRT, VTT, and ASS subtitles must all be detected');

    const srtRes = await httpRequest({ port, reqPath: srtSub.vttUrl });
    assert.strictEqual(srtRes.status, 200);
    assert.ok(String(srtRes.headers['content-type'] || '').includes('text/vtt'));
    assert.ok(srtRes.body.startsWith('WEBVTT'));
    assert.ok(srtRes.body.includes('00:00:01.250 --> 00:00:04.750'));
    assert.ok(srtRes.body.includes('مرحباً في مشغل مجلة الكامل'));

    const vttRes = await httpRequest({ port, reqPath: vttSub.vttUrl });
    assert.strictEqual(vttRes.status, 200);
    assert.ok(String(vttRes.headers['content-type'] || '').includes('text/vtt'));
    assert.ok(vttRes.body.includes('English WebVTT track'));

    const assRes = await httpRequest({ port, reqPath: assSub.vttUrl });
    assert.strictEqual(assRes.status, 200);
    assert.ok(String(assRes.headers['content-type'] || '').includes('text/vtt'));
    assert.ok(assRes.body.startsWith('WEBVTT'));
    assert.ok(assRes.body.includes('ترجمة ASS تجريبية'));

    // Verify original subtitle files on disk are 100% untouched (byte hash & mtime)
    assert.strictEqual(sha256File(m1Srt), srtBeforeHash, 'Original SRT file must NEVER be modified');
    assert.strictEqual(sha256File(m1Vtt), vttBeforeHash, 'Original VTT file must NEVER be modified');
    assert.strictEqual(sha256File(m1Ass), assBeforeHash, 'Original ASS file must NEVER be modified');
    assert.strictEqual(fs.statSync(m1Srt).mtimeMs, srtBeforeMtime, 'Original SRT mtime must remain untouched');
    assert.strictEqual(fs.statSync(m1Ass).mtimeMs, assBeforeMtime, 'Original ASS mtime must remain untouched');

    // 4. Verify Next & Previous navigation across all 3 items in section
    const firstItem = orderedItems[0];
    const middleItem = orderedItems[1];
    const lastItem = orderedItems[2];

    const firstDetail = await httpRequest({ port, reqPath: `/api/library/item/${firstItem.id}` });
    assert.strictEqual(firstDetail.json.prevItem, null, 'First item must have prevItem === null');
    assert.strictEqual(firstDetail.json.nextItem.id, middleItem.id, 'First item nextItem must point to middle item');

    const midDetail = await httpRequest({ port, reqPath: `/api/library/item/${middleItem.id}` });
    assert.strictEqual(midDetail.json.prevItem.id, firstItem.id, 'Middle item prevItem must point to first item');
    assert.strictEqual(midDetail.json.nextItem.id, lastItem.id, 'Middle item nextItem must point to last item');

    const lastDetail = await httpRequest({ port, reqPath: `/api/library/item/${lastItem.id}` });
    assert.strictEqual(lastDetail.json.prevItem.id, middleItem.id, 'Last item prevItem must point to middle item');
    assert.strictEqual(lastDetail.json.nextItem, null, 'Last item must have nextItem === null');

    // 5. Verify Per-Device Watch Position Persistence & Isolation (Device A vs Device B)
    const deviceAHeaders = { 'X-Alkamel-Device': 'dev_lan_phone_alpha_01' };
    const deviceBHeaders = { 'X-Alkamel-Device': 'dev_lan_laptop_beta_02' };

    const saveA = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/playback/progress',
      headers: deviceAHeaders,
      body: {
        itemId: movie1.id,
        positionSeconds: 425.5,
        durationSeconds: 5400,
        videoIndex: 1,
        subtitleIndex: 0
      }
    });
    assert.strictEqual(saveA.status, 200, `Save Device A failed: ${saveA.body}`);
    assert.strictEqual(saveA.json.progress.positionSeconds, 425.5);
    assert.strictEqual(saveA.json.progress.videoIndex, 1);
    assert.strictEqual(saveA.json.progress.subtitleIndex, 0);

    const saveB = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/playback/progress',
      headers: deviceBHeaders,
      body: {
        itemId: movie1.id,
        positionSeconds: 120,
        durationSeconds: 5400,
        videoIndex: 0,
        subtitleIndex: 2
      }
    });
    assert.strictEqual(saveB.status, 200, `Save Device B failed: ${saveB.body}`);

    // Verify isolation on GET /api/library/item/:id and GET /api/playback/progress
    const detailA = await httpRequest({ port, reqPath: `/api/library/item/${movie1.id}`, headers: deviceAHeaders });
    assert.strictEqual(detailA.json.resumeProgress.positionSeconds, 425.5);
    assert.strictEqual(detailA.json.resumeProgress.videoIndex, 1);
    assert.strictEqual(detailA.json.resumeProgress.subtitleIndex, 0);

    const detailB = await httpRequest({ port, reqPath: `/api/library/item/${movie1.id}`, headers: deviceBHeaders });
    assert.strictEqual(detailB.json.resumeProgress.positionSeconds, 120);
    assert.strictEqual(detailB.json.resumeProgress.videoIndex, 0);
    assert.strictEqual(detailB.json.resumeProgress.subtitleIndex, 2);

    const mapA = await httpRequest({ port, reqPath: '/api/playback/progress', headers: deviceAHeaders });
    assert.strictEqual(mapA.status, 200);
    assert.strictEqual(mapA.json.progressMap[String(movie1.id)].positionSeconds, 425.5);

    const mapB = await httpRequest({ port, reqPath: '/api/playback/progress', headers: deviceBHeaders });
    assert.strictEqual(mapB.status, 200);
    assert.strictEqual(mapB.json.progressMap[String(movie1.id)].positionSeconds, 120);

    // Verify sendBeacon text/plain payload + HttpOnly device cookie flow
    const cookieBootstrap = await httpRequest({ port, reqPath: '/api/playback/progress' });
    const deviceCookie = extractCookiePair(cookieBootstrap.headers['set-cookie'], 'alkamel_device_id');
    assert.ok(deviceCookie, 'Server must issue alkamel_device_id cookie when no header is supplied');

    const beaconRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/playback/progress',
      headers: {
        Cookie: deviceCookie,
        'Content-Type': 'text/plain; charset=utf-8'
      },
      body: JSON.stringify({
        itemId: middleItem.id,
        positionSeconds: 77.25,
        durationSeconds: 1800,
        videoIndex: 0,
        subtitleIndex: -1
      })
    });
    assert.strictEqual(beaconRes.status, 200, `Beacon text/plain save failed: ${beaconRes.body}`);
    assert.strictEqual(beaconRes.json.progress.positionSeconds, 77.25);

    // Verify validation & completion auto-reset (>= 96%)
    const invalidNeg = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/playback/progress',
      headers: deviceAHeaders,
      body: { itemId: movie1.id, positionSeconds: -10, durationSeconds: 1000 }
    });
    assert.strictEqual(invalidNeg.status, 400);

    const invalidHuge = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/playback/progress',
      headers: deviceAHeaders,
      body: { itemId: movie1.id, positionSeconds: 999999, durationSeconds: 1000 }
    });
    assert.strictEqual(invalidHuge.status, 400);

    const missingItemRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/playback/progress',
      headers: deviceAHeaders,
      body: { itemId: 999999, positionSeconds: 30, durationSeconds: 1000 }
    });
    assert.strictEqual(missingItemRes.status, 404);

    const completedRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/playback/progress',
      headers: deviceBHeaders,
      body: { itemId: lastItem.id, positionSeconds: 980, durationSeconds: 1000 }
    });
    assert.strictEqual(completedRes.status, 200);
    assert.strictEqual(completedRes.json.progress.completed, true);
    assert.strictEqual(completedRes.json.progress.positionSeconds, 0);

    // 6. Verify playback progress persists across full server restart
    await instance.close();
    instance = null;

    instance = await startServer(startOptions());
    port = instance.port;

    const afterRestartA = await httpRequest({ port, reqPath: `/api/playback/progress/${movie1.id}`, headers: deviceAHeaders });
    assert.strictEqual(afterRestartA.status, 200);
    assert.strictEqual(afterRestartA.json.progress.positionSeconds, 425.5, 'Device A progress must survive server restart');
    assert.strictEqual(afterRestartA.json.progress.videoIndex, 1);

    const afterRestartB = await httpRequest({ port, reqPath: `/api/playback/progress/${movie1.id}`, headers: deviceBHeaders });
    assert.strictEqual(afterRestartB.status, 200);
    assert.strictEqual(afterRestartB.json.progress.positionSeconds, 120, 'Device B progress must survive server restart');

    // Reset Device A without touching Device B
    const resetA = await httpRequest({ port, method: 'DELETE', reqPath: `/api/playback/progress/${movie1.id}`, headers: deviceAHeaders });
    assert.strictEqual(resetA.status, 200);

    const checkResetA = await httpRequest({ port, reqPath: `/api/playback/progress/${movie1.id}`, headers: deviceAHeaders });
    assert.strictEqual(checkResetA.json.progress, null, 'Device A progress must be cleared after DELETE');

    const checkIntactB = await httpRequest({ port, reqPath: `/api/playback/progress/${movie1.id}`, headers: deviceBHeaders });
    assert.strictEqual(checkIntactB.json.progress.positionSeconds, 120, 'Deleting Device A progress must NOT affect Device B');

    // 7. Verify error handling on nonexistent video index
    const badVideoIdx = await httpRequest({ port, reqPath: `/api/movie/${movie1.id}/video/99` });
    assert.strictEqual(badVideoIdx.status, 404, 'Invalid video index must return 404 cleanly');

    // 8. Verify Integrated Player UI markup & JS wiring
    const homeHtml = await httpRequest({ port, reqPath: '/' });
    assert.strictEqual(homeHtml.status, 200);
    assert.ok(homeHtml.body.includes('id="playerModal"'));
    assert.ok(homeHtml.body.includes('id="playerInfoCard"'));
    assert.ok(homeHtml.body.includes('id="playerPrevTopBtn"'));
    assert.ok(homeHtml.body.includes('id="playerNextTopBtn"'));

    const magJs = await httpRequest({ port, reqPath: '/assets/js/magazine.js' });
    assert.strictEqual(magJs.status, 200);
    assert.ok(magJs.body.includes('alkamel-player'));
    assert.ok(magJs.body.includes('vp-error-overlay'));
    assert.ok(magJs.body.includes('vp-resume-banner'));
    assert.ok(magJs.body.includes('/api/playback/progress'));

    console.log('✓ Phase 6 integrated video player tests passed (Range MP4/WebM, quality switch, read-only SRT/VTT/ASS->WebVTT, Prev/Next, per-device resume & restart persistence)');
  } finally {
    if (instance) {
      await instance.close();
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

runPhase6Tests().catch((err) => {
  console.error('✗ Phase 6 tests failed:', err);
  process.exit(1);
});
