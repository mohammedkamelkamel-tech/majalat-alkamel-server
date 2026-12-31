'use strict';

/**
 * مجلة الكامل — اختبار التحقق الفعلي الشامل (المراحل 1 + 2 + 3)
 * يختبر السيرفر المحلي عبر طلبات HTTP حقيقية:
 * 1. إعدادات 10.10.10.10 والمنفذ القابل للتغيير
 * 2. UTF-8 Arabic JSON APIs (GET & POST)
 * 3. تقديم ملفات حقيقية: فيديو + صوت + صورة + مستند PDF + مقالة نصية
 * 4. HTTP Range Requests الفعلية (206 بداية/وسط/نهاية، HEAD، 416 خارج النطاق)
 * 5. إدارة الأخطاء وتسجيلها في ملفات Logs الفعلية
 * 6. صفحة فحص حالة السيرفر (/status و /api/status)
 * 7. تعدد الأجهزة والاتصالات المتزامنة (12 طلباً متوازياً)
 * 8. حماية المسارات ومنع الوصول لملفات Windows والملفات الحساسة (403)
 */
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { startServer } = require('../server');
const { isBlockedSystemPath } = require('../lib/scanner');

function httpRequest(port, urlPath, options = {}) {
  return new Promise((resolve, reject) => {
    const method = options.method || 'GET';
    const headers = { ...(options.headers || {}) };
    const bodyBuf = options.body !== undefined
      ? (Buffer.isBuffer(options.body) ? options.body : Buffer.from(String(options.body), 'utf8'))
      : null;

    if (bodyBuf && !headers['Content-Length']) {
      headers['Content-Length'] = bodyBuf.length;
    }

    const req = http.request({ hostname: '127.0.0.1', port, path: urlPath, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const buffer = Buffer.concat(chunks);
        resolve({
          status: res.statusCode,
          headers: res.headers,
          buffer,
          body: buffer.toString('utf8')
        });
      });
    });

    req.on('error', reject);
    req.setTimeout(8000, () => req.destroy(new Error(`Timeout on ${method} ${urlPath}`)));
    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

const { createSafeTestTempDir } = require('./test-tmp');

async function run() {
  const baseDir = path.resolve(__dirname, '..');
  const tmpRoot = createSafeTestTempDir('alkamel-smoke-');
  const tmpDbPath = path.join(tmpRoot, 'magazine.db');
  const tmpBackupsDir = path.join(tmpRoot, 'backups');
  fs.mkdirSync(tmpBackupsDir, { recursive: true });

  const testDir = path.join(baseDir, 'library', 'مقالات وتقارير', '__phase3_verify_tmp');
  fs.mkdirSync(testDir, { recursive: true });

  // Prepare real sample files (video, audio, PDF document, poster image) inside an authorized library directory
  const videoBytes = Buffer.from('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz-ALKAMEL-RANGE-TEST!', 'utf8');
  const audioBytes = Buffer.from('ID3-ALKAMEL-AUDIO-STREAM-TEST-PAYLOAD-1234567890', 'utf8');
  const pdfBytes = Buffer.from('%PDF-1.4\n% Alkamel Magazine Local PDF Test\n%%EOF\n', 'utf8');
  // Minimal valid 1x1 PNG
  const pngBytes = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64'
  );

  const testVideoFile = path.join(testDir, 'فيديو اختبار التقديم.mp4');
  const testAudioFile = path.join(testDir, 'ملف صوتي عربي.mp3');
  const testPdfFile = path.join(testDir, 'مستند مجلة الكامل.pdf');
  const testPosterFile = path.join(testDir, 'poster.png');

  fs.writeFileSync(testVideoFile, videoBytes);
  fs.writeFileSync(testAudioFile, audioBytes);
  fs.writeFileSync(testPdfFile, pdfBytes);
  fs.writeFileSync(testPosterFile, pngBytes);

  console.log('[TEST] Starting Alkamel Magazine server for full Phase 1 + 2 + 3 verification...');
  const instance = await startServer({
    host: '127.0.0.1',
    port: 0,
    silent: true,
    disableSignalHandlers: true,
    skipPidFile: true,
    skipConfigFileSave: true,
    preserveDbNetworkSettings: true,
    startupSyncDelayMs: 50,
    dbPath: tmpDbPath,
    backupsDir: tmpBackupsDir
  });

  try {
    const { port } = instance;
    console.log(`[TEST] Server listening on http://127.0.0.1:${port}`);

    // 1. Health & UTF-8 Arabic JSON Header Check
    const healthRes = await httpRequest(port, '/api/health');
    assert.strictEqual(healthRes.status, 200, 'Expected /api/health HTTP 200');
    assert.ok(
      String(healthRes.headers['content-type'] || '').toLowerCase().includes('charset=utf-8'),
      'API JSON must declare UTF-8 charset'
    );
    const health = JSON.parse(healthRes.body);
    assert.strictEqual(health.ok, true);
    assert.strictEqual(health.ready, true);
    assert.strictEqual(health.app, 'استراحة الكامل');
    assert.strictEqual(health.serverHost, '10.10.10.10');
    assert.strictEqual(health.databaseReady, true);
    console.log(`[OK] /api/health -> ${health.app} (${health.serverHost}, UTF-8 JSON, DB ready, boot=${health.startupDurationMs}ms)`);

    // 2. Live Status Page (/status) & Detailed Status API (/api/status)
    const statusPageRes = await httpRequest(port, '/status');
    assert.strictEqual(statusPageRes.status, 200, 'Expected /status HTTP 200');
    assert.ok(statusPageRes.body.includes('lang="ar" dir="rtl"'), '/status must be Arabic RTL');
    assert.ok(statusPageRes.body.includes('/assets/js/status.js'), '/status must load status.js');

    const statusApiRes = await httpRequest(port, '/api/status');
    assert.strictEqual(statusApiRes.status, 200, 'Expected /api/status HTTP 200');
    const statusData = JSON.parse(statusApiRes.body);
    assert.strictEqual(statusData.network.configuredHost, '10.10.10.10');
    assert.strictEqual(statusData.network.singlePortOnly, true);
    assert.strictEqual(statusData.capabilities.utf8ArabicJson, true);
    assert.strictEqual(statusData.capabilities.httpRangeRequests, true);
    assert.strictEqual(statusData.capabilities.pathTraversalProtection, true);
    assert.strictEqual(statusData.capabilities.windowsSystemPathProtection, true);
    assert.ok(statusData.logs.fileCount >= 1, 'Expected active log files in logs directory');
    console.log(`[OK] /status & /api/status -> singlePortOnly=true, logs=${statusData.logs.fileCount} files`);

    // 3. Magazine UI (/) + CSS/JS Assets + Admin Panel (/admin, /admin/sections)
    const homeRes = await httpRequest(port, '/');
    assert.strictEqual(homeRes.status, 200);
    assert.ok(homeRes.body.includes('lang="ar" dir="rtl"'));
    assert.ok(homeRes.body.includes('href="/status"'), 'Home UI should link to /status page');
    assert.strictEqual((await httpRequest(port, '/assets/css/magazine.css')).status, 200);
    assert.strictEqual((await httpRequest(port, '/assets/js/magazine.js')).status, 200);
    assert.strictEqual((await httpRequest(port, '/assets/js/status.js')).status, 200);
    assert.strictEqual((await httpRequest(port, '/admin')).status, 200);
    assert.strictEqual((await httpRequest(port, '/admin/sections')).status, 200);
    console.log('[OK] UI HTML, CSS, JS, /status, /admin, /admin/sections verified');

    // Wait briefly for the deferred post-listen background startup scan to complete
    for (let w = 0; w < 60; w++) {
      const hWait = JSON.parse((await httpRequest(port, '/api/health')).body);
      if (hWait.startupSyncStatus === 'completed') break;
      await new Promise((r) => setTimeout(r, 80));
    }

    // 4. Find indexed test media items via live Search API (Arabic UTF-8 query)
    const searchRes = await httpRequest(port, `/api/library/browse?q=${encodeURIComponent('اختبار التقديم')}`);
    assert.strictEqual(searchRes.status, 200);
    const searchData = JSON.parse(searchRes.body);
    const videoCard = searchData.items.find((it) => it.type === 'video' && it.title.includes('اختبار التقديم'));
    assert.ok(videoCard, 'Auto-scanner should have indexed temporary test MP4 video');

    const audioSearch = JSON.parse((await httpRequest(port, `/api/library/browse?q=${encodeURIComponent('ملف صوتي عربي')}`)).body);
    const audioCard = audioSearch.items.find((it) => it.type === 'audio');
    assert.ok(audioCard, 'Auto-scanner should have indexed temporary test MP3 audio');

    const pdfSearch = JSON.parse((await httpRequest(port, `/api/library/browse?q=${encodeURIComponent('مستند مجلة الكامل')}`)).body);
    const pdfCard = pdfSearch.items.find((it) => it.type === 'download' && it.extension === '.pdf');
    assert.ok(pdfCard, 'Auto-scanner should have indexed temporary test PDF document');

    // 5. Real HTTP Range Requests on Video (/api/stream/:id) — Seeking Forward, Backward, Suffix, HEAD, and 416
    const headRes = await httpRequest(port, `/api/stream/${videoCard.id}`, { method: 'HEAD' });
    assert.strictEqual(headRes.status, 200, 'Expected HEAD 200');
    assert.strictEqual(headRes.headers['accept-ranges'], 'bytes', 'Expected Accept-Ranges: bytes');
    assert.strictEqual(Number(headRes.headers['content-length']), videoBytes.length);
    assert.strictEqual(headRes.headers['content-type'], 'video/mp4');

    const rangeStartRes = await httpRequest(port, `/api/stream/${videoCard.id}`, {
      headers: { Range: 'bytes=0-15' }
    });
    assert.strictEqual(rangeStartRes.status, 206, 'Expected 206 Partial Content for bytes=0-15');
    assert.strictEqual(rangeStartRes.headers['content-range'], `bytes 0-15/${videoBytes.length}`);
    assert.deepStrictEqual(rangeStartRes.buffer, videoBytes.subarray(0, 16));

    const rangeMidRes = await httpRequest(port, `/api/stream/${videoCard.id}`, {
      headers: { Range: 'bytes=20-45' }
    });
    assert.strictEqual(rangeMidRes.status, 206, 'Expected 206 Partial Content for mid-stream seek');
    assert.strictEqual(rangeMidRes.headers['content-range'], `bytes 20-45/${videoBytes.length}`);
    assert.deepStrictEqual(rangeMidRes.buffer, videoBytes.subarray(20, 46));

    const rangeSuffixRes = await httpRequest(port, `/api/stream/${videoCard.id}`, {
      headers: { Range: 'bytes=-10' }
    });
    assert.strictEqual(rangeSuffixRes.status, 206, 'Expected 206 Partial Content for suffix range');
    assert.deepStrictEqual(rangeSuffixRes.buffer, videoBytes.subarray(videoBytes.length - 10));

    const rangeInvalidRes = await httpRequest(port, `/api/stream/${videoCard.id}`, {
      headers: { Range: 'bytes=99999-100500' }
    });
    assert.strictEqual(rangeInvalidRes.status, 416, 'Expected 416 Range Not Satisfiable');
    console.log('[OK] HTTP Range Requests verified (HEAD 200, bytes=0-15 206, bytes=20-45 206, suffix 206, invalid 416)');

    // 6. Serve Audio, PDF Document (inline + download), and Folder Poster Image (PNG)
    const audioRes = await httpRequest(port, `/api/media/${audioCard.id}`);
    assert.strictEqual(audioRes.status, 200);
    assert.strictEqual(audioRes.headers['content-type'], 'audio/mpeg');
    assert.deepStrictEqual(audioRes.buffer, audioBytes);

    const pdfInlineRes = await httpRequest(port, `/api/media/${pdfCard.id}`);
    assert.strictEqual(pdfInlineRes.status, 200);
    assert.strictEqual(pdfInlineRes.headers['content-type'], 'application/pdf');
    assert.ok(String(pdfInlineRes.headers['content-disposition'] || '').startsWith('inline'));
    assert.deepStrictEqual(pdfInlineRes.buffer, pdfBytes);

    const posterRes = await httpRequest(port, `/api/item-poster/${videoCard.id}`);
    assert.strictEqual(posterRes.status, 200);
    assert.strictEqual(posterRes.headers['content-type'], 'image/png');
    assert.deepStrictEqual(posterRes.buffer, pngBytes);
    console.log('[OK] Media serving verified (MP4 video, MP3 audio, PDF document, PNG image)');

    // 7. Real Arabic UTF-8 POST API + Malformed JSON Error Logging Verification
    const badJsonRes = await httpRequest(port, '/api/public/requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: '{"broken_json": '
    });
    assert.strictEqual(badJsonRes.status, 400, 'Malformed JSON must return 400');
    const badJsonBody = JSON.parse(badJsonRes.body);
    assert.strictEqual(badJsonBody.ok, false);
    assert.ok(badJsonBody.error.includes('JSON'), 'Expected Arabic JSON parse error message');

    const logFiles = fs.readdirSync(path.join(baseDir, 'logs'));
    assert.ok(logFiles.some((f) => f.startsWith('server-')), 'Expected server-*.log file');
    assert.ok(logFiles.some((f) => f.startsWith('access-')), 'Expected access-*.log file');
    assert.ok(logFiles.some((f) => f.startsWith('error-')), 'Expected error-*.log file');
    console.log(`[OK] Structured Logs verified on disk: ${logFiles.join(', ')}`);

    // 8. Path Traversal & Windows System Files Security Verification
    const attackUrls = [
      '/%2e%2e/server.js',
      '/uploads/posters/..%2f..%2fmagazine.db',
      '/.env',
      '/config/server.config.json',
      '/logs/error.log'
    ];
    for (const badUrl of attackUrls) {
      const r = await httpRequest(port, badUrl);
      assert.strictEqual(r.status, 403, `Expected HTTP 403 for blocked path ${badUrl}, got ${r.status}`);
    }
    assert.strictEqual(isBlockedSystemPath('C:\\Windows\\System32\\cmd.exe'), true);
    assert.strictEqual(isBlockedSystemPath('C:\\Users\\Admin\\Documents\\secret.txt'), true);
    assert.strictEqual(isBlockedSystemPath('C:\\Program Files\\test'), true);
    assert.strictEqual(isBlockedSystemPath('\\\\10.10.10.1\\C$\\Windows'), true);
    console.log(`[OK] Path security verified (${attackUrls.length} traversal/sensitive URLs blocked with 403 + Windows system paths denied)`);

    // 9. Multi-Device Concurrent Load Test (12 simultaneous requests)
    const concurrentTasks = [
      httpRequest(port, '/api/status'),
      httpRequest(port, '/api/health'),
      httpRequest(port, '/api/library/sections'),
      httpRequest(port, '/api/library/browse?sort=default'),
      httpRequest(port, '/api/library/browse?sort=newest'),
      httpRequest(port, '/api/library/browse?sort=views'),
      httpRequest(port, `/api/stream/${videoCard.id}`, { headers: { Range: 'bytes=0-19' } }),
      httpRequest(port, `/api/stream/${videoCard.id}`, { headers: { Range: 'bytes=20-39' } }),
      httpRequest(port, `/api/stream/${videoCard.id}`, { headers: { Range: 'bytes=40-59' } }),
      httpRequest(port, `/api/media/${audioCard.id}`),
      httpRequest(port, `/api/media/${pdfCard.id}`),
      httpRequest(port, `/api/item-poster/${videoCard.id}`)
    ];
    const concurrentResults = await Promise.all(concurrentTasks);
    assert.ok(
      concurrentResults.every((r) => r.status === 200 || r.status === 206),
      'All 12 concurrent multi-device requests must succeed with 200 or 206'
    );
    console.log('[OK] Concurrency verified (12 parallel mixed API/Range/media requests succeeded)');

    console.log('\n[PASS] Full Phase 1 + 2 + 3 verification passed: 10.10.10.10 config, UTF-8 Arabic JSON, Image/Video/Audio/PDF media, HTTP Range 206/416, Logs, /status page, Concurrency, and Path Security all operational.');
  } finally {
    await instance.close();
    fs.rmSync(testDir, { recursive: true, force: true });
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error('[FAIL] Verification failed:', err);
  process.exit(1);
});
