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

    const reqHeaders = { 'X-Requested-With': 'XMLHttpRequest', ...headers };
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
          resolve({ status: res.statusCode, headers: res.headers, body: raw.toString('utf8'), raw, json });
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

const { createSafeTestTempDir } = require('./test-tmp');

async function run() {
  const tempRoot = createSafeTestTempDir('alkamel-phase13-');
  const tmpDbPath = path.join(tempRoot, 'magazine.db');
  const tmpBackupsDir = path.join(tempRoot, 'backups');
  const libraryDir = path.join(tempRoot, 'movies_lib');
  const missingDir = path.join(tempRoot, 'non_existent_drive_folder');
  fs.mkdirSync(libraryDir, { recursive: true });

  // Seed 2 real movies on disk (one with CSV formula characters to verify export sanitization)
  const movieA = path.join(libraryDir, 'فيلم البطل العربي 2025');
  const movieB = path.join(libraryDir, '=SUM(1,2) فيلم اختبار التصدير');
  fs.mkdirSync(movieA, { recursive: true });
  fs.mkdirSync(movieB, { recursive: true });
  fs.writeFileSync(path.join(movieA, 'hero.mp4'), Buffer.alloc(64 * 1024, 0x41));
  fs.writeFileSync(path.join(movieB, 'formula.mp4'), Buffer.alloc(32 * 1024, 0x42));

  const adminPass = `Adm13-${crypto.randomBytes(6).toString('hex')}`;
  const memberPass = `Mem13-${crypto.randomBytes(6).toString('hex')}`;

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

  let instance = await startServer(startOptions());
  const port = instance.port;

  try {
    // 1. Setup Admin & Member + Enforce RBAC on all Phase 13 Reports routes
    const setupRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/admin/auth/setup',
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
      body: { username: 'admin13', displayName: 'مدير التقارير', password: adminPass }
    });
    assert.strictEqual(setupRes.status, 201, `Admin setup failed: ${setupRes.body}`);
    const adminCookie = extractCookiePair(setupRes.headers['set-cookie'], 'alkamel_admin_sid');

    const createMem = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/admin/users',
      headers: { Cookie: adminCookie },
      body: { username: 'sami_member', displayName: 'سامي', password: memberPass, role: 'user' }
    });
    assert.strictEqual(createMem.status, 201);

    const loginMem = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/auth/login',
      headers: { 'User-Agent': 'Mozilla/5.0 (Linux; Android 14; Pixel 8)' },
      body: { username: 'sami_member', password: memberPass }
    });
    assert.strictEqual(loginMem.status, 200);
    const memberCookie = extractCookiePair(loginMem.headers['set-cookie'], 'alkamel_admin_sid');

    // Member MUST be denied access (403) on all report & export endpoints
    for (const p of [
      '/api/admin/reports/overview',
      '/api/admin/reports/period?period=week',
      '/api/admin/reports/errors',
      '/api/admin/reports/operations',
      '/api/admin/reports/export?period=week&format=csv'
    ]) {
      const denied = await httpRequest({ port, reqPath: p, headers: { Cookie: memberCookie } });
      assert.strictEqual(denied.status, 403, `Regular user must get 403 on ${p}`);
    }

    // 2. Create Section with real movies folder + missing folder (to test library health & scan errors)
    const secRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/admin/sections',
      headers: { Cookie: adminCookie },
      body: {
        name: 'أفلام عربية 2025',
        sectionType: 'movies',
        scanPaths: [libraryDir, missingDir],
        autoScanEnabled: true,
        isHidden: false
      }
    });
    assert.strictEqual(secRes.status, 201, `Section creation failed: ${secRes.body}`);

    // 3. Req 14: Rescan movies library via /api/admin/server/sync-all
    const syncAllRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/admin/server/sync-all',
      headers: { Cookie: adminCookie },
      body: {}
    });
    assert.strictEqual(syncAllRes.status, 200, `Global rescan failed: ${syncAllRes.body}`);

    // Find the indexed movie IDs from library search/browse and trigger genuine views
    const browseRes = await httpRequest({
      port,
      reqPath: `/api/library/browse?sectionId=${secRes.json.section.id}`,
      headers: { Cookie: memberCookie, 'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0)' }
    });
    assert.strictEqual(browseRes.status, 200);
    const indexedMovies = (browseRes.json.items || []).filter((i) => i.type === 'movie');
    assert.ok(indexedMovies.length >= 2, `Expected >=2 indexed movies, got ${indexedMovies.length}`);

    const heroMovie = indexedMovies.find((m) => m.title.includes('البطل العربي')) || indexedMovies[0];
    // Watch hero movie 3 times so it leads "أكثر الأفلام مشاهدة"
    for (let i = 0; i < 3; i += 1) {
      const viewRes = await httpRequest({
        port,
        method: 'POST',
        reqPath: `/api/library/item/${heroMovie.id}/view`,
        headers: { Cookie: memberCookie, 'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0)' },
        body: {}
      });
      assert.strictEqual(viewRes.status, 200);
    }

    // 4. Req 13: Create an instant database backup
    const backupRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/admin/database/backups',
      headers: { Cookie: adminCookie },
      body: { label: 'phase13-test' }
    });
    assert.strictEqual(backupRes.status, 201, `Backup creation failed: ${backupRes.body}`);

    // 5. Req 15: Update general settings via dashboard API
    const setRes = await httpRequest({
      port,
      method: 'PUT',
      reqPath: '/api/admin/settings',
      headers: { Cookie: adminCookie },
      body: {
        settings: {
          site_name: 'مجلة الكامل التنفيذية',
          auto_scan_interval_minutes: '20',
          notifications_enabled: '1'
        }
      }
    });
    assert.strictEqual(setRes.status, 200);

    // 6. Req 1–15: Fetch Executive Overview & Verify ALL Real Metrics
    const ovRes = await httpRequest({
      port,
      reqPath: '/api/admin/reports/overview?period=week',
      headers: { Cookie: adminCookie }
    });
    assert.strictEqual(ovRes.status, 200);
    const ov = ovRes.json;

    // Req 1: Users count
    assert.strictEqual(ov.kpis.usersCount, 2, 'Should report 2 real users');
    assert.strictEqual(ov.users.activeUsers, 2);

    // Req 2: Connected devices count (at least 2 distinct devices: Windows Admin + Android/iPhone Member)
    assert.ok(ov.kpis.connectedDevicesCount >= 2, `Expected >=2 connected devices, got ${ov.kpis.connectedDevicesCount}`);

    // Req 3: Movies & files count
    assert.ok(ov.kpis.moviesCount >= 2, 'Should report >=2 indexed movies');
    assert.ok(ov.kpis.filesCount >= 2, 'Should report >=2 files/items');

    // Req 4 & 5: Views & Most viewed movies
    assert.ok(ov.kpis.totalViews >= 3, 'Total views must reflect real watch events');
    assert.ok(ov.topMovies.length >= 2, 'Top movies list must be populated');
    assert.strictEqual(ov.topMovies[0].id, heroMovie.id, 'Most viewed movie must rank #1');
    assert.ok(ov.topMovies[0].views >= 3, 'Top movie views count must match real views');

    // Req 6: Recent active users
    assert.ok(ov.users.recentActiveUsers.some((u) => u.username === 'sami_member'), 'Recent active users must include sami_member');

    // Req 7: Server status
    assert.strictEqual(ov.server.status, 'online');
    assert.ok(ov.server.memoryRssMB > 0);
    assert.ok(ov.server.uptimeSeconds >= 0);

    // Req 8: Storage used
    assert.ok(ov.storage.databaseBytes > 0, 'Database bytes must be > 0');
    assert.ok(ov.storage.indexedLibraryBytes >= 96 * 1024, 'Indexed library bytes must reflect real movie file sizes');
    assert.ok(ov.storage.backupsBytes > 0, 'Backups storage must reflect created backup');

    // Req 9: Movies library health
    assert.ok(ov.moviesLibrary.onlinePathsCount >= 1, 'At least 1 existing path should be online');
    assert.ok(ov.moviesLibrary.offlinePathsCount >= 1, 'Missing path(s) should be flagged offline');
    assert.ok(ov.moviesLibrary.scanErrorsCount >= 1, 'Missing path should record a scan error');

    // Req 10: Error logs (server + scan)
    const errRes = await httpRequest({ port, reqPath: '/api/admin/reports/errors?source=all', headers: { Cookie: adminCookie } });
    assert.strictEqual(errRes.status, 200);
    assert.ok(errRes.json.totalScanErrors >= 1, 'Error log must include scan errors');
    assert.ok(errRes.json.entries.some((e) => e.source === 'scan'), 'Error entries must contain scan error record');

    // Req 11: Admin operations audit log
    const opsRes = await httpRequest({ port, reqPath: '/api/admin/reports/operations?source=all', headers: { Cookie: adminCookie } });
    assert.strictEqual(opsRes.status, 200);
    assert.ok(opsRes.json.entries.some((e) => e.source === 'admin'), 'Operations log must contain admin actions');
    assert.ok(opsRes.json.entries.some((e) => e.source === 'auth'), 'Operations log must contain auth events');

    // Req 13 & 15 in overview
    assert.ok(ov.backups.length >= 1, 'Overview must include created backup');
    assert.strictEqual(ov.generalSettings.site_name, 'مجلة الكامل التنفيذية');

    // 7. Req 12: Daily (24h), Weekly (7d), Monthly (30d) Period Reports
    const dayRes = await httpRequest({ port, reqPath: '/api/admin/reports/period?period=day', headers: { Cookie: adminCookie } });
    const weekRes = await httpRequest({ port, reqPath: '/api/admin/reports/period?period=week', headers: { Cookie: adminCookie } });
    const monthRes = await httpRequest({ port, reqPath: '/api/admin/reports/period?period=month', headers: { Cookie: adminCookie } });
    assert.strictEqual(dayRes.status, 200);
    assert.strictEqual(weekRes.status, 200);
    assert.strictEqual(monthRes.status, 200);
    assert.strictEqual(dayRes.json.report.series.length, 24, 'Day report must have 24 hourly buckets');
    assert.strictEqual(weekRes.json.report.series.length, 7, 'Week report must have 7 daily buckets');
    assert.strictEqual(monthRes.json.report.series.length, 30, 'Month report must have 30 daily buckets');
    assert.ok(dayRes.json.report.totals.views >= 3, 'Day report views total must match real views');
    assert.ok(weekRes.json.report.totals.adminOps >= 1, 'Week report adminOps total must be >= 1');
    assert.ok(monthRes.json.report.totals.logins >= 2, 'Month report logins total must be >= 2');

    // 8. Export Reports (JSON, CSV with BOM + Formula Neutralization, Printable HTML)
    const expJson = await httpRequest({ port, reqPath: '/api/admin/reports/export?period=week&format=json', headers: { Cookie: adminCookie } });
    assert.strictEqual(expJson.status, 200);
    assert.ok(String(expJson.headers['content-disposition'] || '').includes('.json'));
    assert.strictEqual(expJson.json.kpis.usersCount, 2);

    const expCsv = await httpRequest({ port, reqPath: '/api/admin/reports/export?period=month&format=csv', headers: { Cookie: adminCookie } });
    assert.strictEqual(expCsv.status, 200);
    assert.ok(expCsv.body.startsWith('\uFEFF'), 'CSV export must start with UTF-8 BOM for Arabic Excel');
    assert.ok(expCsv.body.includes("'=SUM(1,2)"), 'CSV export must neutralize formula injection cells starting with =');
    assert.ok(expCsv.body.includes('فيلم البطل العربي'), 'CSV export must include real Arabic movie title');

    const expHtml = await httpRequest({ port, reqPath: '/api/admin/reports/export?period=day&format=html', headers: { Cookie: adminCookie } });
    assert.strictEqual(expHtml.status, 200);
    assert.ok(expHtml.body.includes('<html lang="ar" dir="rtl">'), 'HTML export must be RTL Arabic');
    assert.ok(expHtml.body.includes('مجلة الكامل التنفيذية'), 'HTML export must include updated site name');

    // 9. Verify Admin UI & Frontend Module Serve Properly
    const adminHtml = await httpRequest({ port, reqPath: '/admin' });
    assert.strictEqual(adminHtml.status, 200);
    assert.ok(adminHtml.body.includes('/assets/js/admin-reports.js'), 'Admin HTML must load admin-reports.js');

    const reportsJs = await httpRequest({ port, reqPath: '/assets/js/admin-reports.js' });
    assert.strictEqual(reportsJs.status, 200);

    console.log('✅ Phase 13 Executive Dashboard, Real Analytics & Report Export Tests Passed (all 15 requirements + CSV/JSON/HTML exports verified)!');
  } finally {
    if (instance && typeof instance.close === 'function') {
      await instance.close().catch(() => {});
    }
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    } catch (_e) {}
  }
}

run().catch((err) => {
  console.error('❌ Phase 13 test failed:', err);
  process.exit(1);
});
