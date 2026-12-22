'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const net = require('net');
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

const { createSafeTestTempDir } = require('./test-tmp');

async function runPhase4Tests() {
  const tmpDir = createSafeTestTempDir('alkamel-phase4-');
  const tmpDbPath = path.join(tmpDir, 'magazine.db');
  const tmpBackupsDir = path.join(tmpDir, 'backups');
  const tmpMediaDir = path.join(tmpDir, 'media-root');
  fs.mkdirSync(tmpMediaDir, { recursive: true });

  // Runtime-generated secrets for test accounts (zero hardcoded passwords)
  const adminPassword = `Adm-${crypto.randomBytes(6).toString('hex')}`;
  const editorPassword = `Edt-${crypto.randomBytes(6).toString('hex')}`;
  const viewerPassword = `Vwr-${crypto.randomBytes(6).toString('hex')}`;

  let instance = null;

  try {
    // =========================================================================
    // Boot #1: Fresh isolated SQLite database
    // =========================================================================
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
    const port1 = instance.port;

    // 1. Verify fresh DB has no hardcoded admin accounts
    const status0 = await httpRequest({ port: port1, reqPath: '/api/admin/auth/status' });
    assert.strictEqual(status0.status, 200);
    assert.strictEqual(status0.json.configured, false, 'Fresh DB must not ship hardcoded admin credentials');
    assert.strictEqual(status0.json.authenticated, false);

    // 2. First-run admin setup + verify HttpOnly cookie + verify password is hashed on disk
    const setupRes = await httpRequest({
      port: port1,
      method: 'POST',
      reqPath: '/api/admin/auth/setup',
      headers: { 'X-Requested-With': 'XMLHttpRequest' },
      body: {
        username: 'chiefadmin',
        displayName: 'المدير الرئيسي',
        password: adminPassword,
        remember: true
      }
    });
    assert.strictEqual(setupRes.status, 201, `Setup failed: ${setupRes.body}`);
    const setCookieStr = String((setupRes.headers['set-cookie'] || [])[0] || '');
    assert.ok(setCookieStr.includes('alkamel_admin_sid='), 'Expected HttpOnly session cookie');
    assert.ok(setCookieStr.toLowerCase().includes('httponly'), 'Session cookie must be HttpOnly');
    const adminCookie = extractCookiePair(setupRes.headers['set-cookie'], 'alkamel_admin_sid');
    assert.ok(adminCookie, 'Cookie pair missing');

    // Confirm raw password is NEVER stored in plaintext inside magazine.db
    const dbBytesAfterSetup = fs.readFileSync(tmpDbPath);
    assert.strictEqual(
      dbBytesAfterSetup.includes(Buffer.from(adminPassword, 'utf8')),
      false,
      'Plaintext password must NEVER exist inside SQLite file'
    );

    // 3. Real login checks (wrong password -> 401, right password -> 200)
    const badLogin = await httpRequest({
      port: port1,
      method: 'POST',
      reqPath: '/api/admin/auth/login',
      body: { username: 'chiefadmin', password: 'wrong-password-xyz' }
    });
    assert.strictEqual(badLogin.status, 401, 'Invalid credentials must return 401');

    const goodLogin = await httpRequest({
      port: port1,
      method: 'POST',
      reqPath: '/api/admin/auth/login',
      body: { username: 'chiefadmin', password: adminPassword, remember: true }
    });
    assert.strictEqual(goodLogin.status, 200);
    const adminAuthHeaders = {
      Cookie: extractCookiePair(goodLogin.headers['set-cookie'], 'alkamel_admin_sid'),
      'X-Requested-With': 'XMLHttpRequest'
    };

    // Confirm cookie-only authenticated access works
    const dashRes = await httpRequest({ port: port1, reqPath: '/api/admin/dashboard', headers: adminAuthHeaders });
    assert.strictEqual(dashRes.status, 200);
    assert.strictEqual(dashRes.json.dbPath, tmpDbPath);

    // Confirm /backups/ is blocked from public HTTP access
    const directBackupProbe = await httpRequest({ port: port1, reqPath: '/backups/test.db' });
    assert.strictEqual(directBackupProbe.status, 403, 'Direct public access to /backups/ must be blocked');

    // 4. Users & RBAC (create editor & viewer, update role/name, verify 403 enforcement)
    const createEditor = await httpRequest({
      port: port1,
      method: 'POST',
      reqPath: '/api/admin/users',
      headers: adminAuthHeaders,
      body: { username: 'editor1', displayName: 'محرر القسم', role: 'editor', password: editorPassword }
    });
    assert.strictEqual(createEditor.status, 201);
    const editorId = createEditor.json.id;

    const createViewer = await httpRequest({
      port: port1,
      method: 'POST',
      reqPath: '/api/admin/users',
      headers: adminAuthHeaders,
      body: { username: 'viewer1', displayName: 'مراقب تقارير', role: 'viewer', password: viewerPassword }
    });
    assert.strictEqual(createViewer.status, 201);

    const updateEditor = await httpRequest({
      port: port1,
      method: 'PUT',
      reqPath: `/api/admin/users/${editorId}`,
      headers: adminAuthHeaders,
      body: { displayName: 'محرر المحتوى المعتمد', role: 'editor' }
    });
    assert.strictEqual(updateEditor.status, 200);

    // Login as editor and test RBAC
    const editorLogin = await httpRequest({
      port: port1,
      method: 'POST',
      reqPath: '/api/admin/auth/login',
      body: { username: 'editor1', password: editorPassword }
    });
    assert.strictEqual(editorLogin.status, 200);
    const editorHeaders = {
      Authorization: `Bearer ${editorLogin.json.token}`,
      'X-Requested-With': 'XMLHttpRequest'
    };

    const editorUsersForbidden = await httpRequest({ port: port1, reqPath: '/api/admin/users', headers: editorHeaders });
    assert.strictEqual(editorUsersForbidden.status, 403, 'Editor must NOT manage users');

    const editorDbForbidden = await httpRequest({
      port: port1,
      method: 'POST',
      reqPath: '/api/admin/database/backups',
      headers: editorHeaders,
      body: { label: 'should-fail' }
    });
    assert.strictEqual(editorDbForbidden.status, 403, 'Editor must NOT trigger DB backup/restore');

    // Login as viewer and test read-only RBAC
    const viewerLogin = await httpRequest({
      port: port1,
      method: 'POST',
      reqPath: '/api/admin/auth/login',
      body: { username: 'viewer1', password: viewerPassword }
    });
    assert.strictEqual(viewerLogin.status, 200);
    const viewerHeaders = {
      Authorization: `Bearer ${viewerLogin.json.token}`,
      'X-Requested-With': 'XMLHttpRequest'
    };
    const viewerSecForbidden = await httpRequest({
      port: port1,
      method: 'POST',
      reqPath: '/api/admin/sections',
      headers: viewerHeaders,
      body: { name: 'قسم محظور' }
    });
    assert.strictEqual(viewerSecForbidden.status, 403, 'Viewer must NOT create sections');

    // 5. Sections CRUD + Reordering (editor can create/edit sections)
    const secCreate1 = await httpRequest({
      port: port1,
      method: 'POST',
      reqPath: '/api/admin/sections',
      headers: editorHeaders,
      body: {
        name: 'وثائقيات علمية',
        sectionType: 'movies',
        contentMode: 'both',
        scanPaths: [tmpMediaDir],
        autoScanEnabled: true
      }
    });
    assert.strictEqual(secCreate1.status, 201);
    const sec1Id = secCreate1.json.section.id;

    const secCreate2 = await httpRequest({
      port: port1,
      method: 'POST',
      reqPath: '/api/admin/sections',
      headers: adminAuthHeaders,
      body: { name: 'مقالات تقنية', sectionType: 'articles', contentMode: 'manual', autoScanEnabled: false }
    });
    assert.strictEqual(secCreate2.status, 201);
    const sec2Id = secCreate2.json.section.id;

    const secUpdate1 = await httpRequest({
      port: port1,
      method: 'PUT',
      reqPath: `/api/admin/sections/${sec1Id}`,
      headers: adminAuthHeaders,
      body: { name: 'وثائقيات الكامل HD', subtitle: 'أفلام وثائقية مختارة' }
    });
    assert.strictEqual(secUpdate1.status, 200);
    assert.strictEqual(secUpdate1.json.section.title, 'وثائقيات الكامل HD');

    // Batch reorder so sec2Id appears before sec1Id
    const reorderRes = await httpRequest({
      port: port1,
      method: 'PUT',
      reqPath: '/api/admin/sections/reorder',
      headers: adminAuthHeaders,
      body: { orderedIds: [sec2Id, sec1Id] }
    });
    assert.strictEqual(reorderRes.status, 200);

    const listSecAfterOrder = await httpRequest({ port: port1, reqPath: '/api/admin/sections', headers: adminAuthHeaders });
    const idsInOrder = listSecAfterOrder.json.sections.map((s) => s.id);
    assert.ok(idsInOrder.indexOf(sec2Id) < idsInOrder.indexOf(sec1Id), 'Reordered section order must persist');

    // 6. Content (Manual Item) CRUD
    const itemCreate = await httpRequest({
      port: port1,
      method: 'POST',
      reqPath: '/api/admin/items',
      headers: editorHeaders,
      body: {
        sectionId: sec2Id,
        itemType: 'article',
        title: 'دليل تشغيل مجلة الكامل محلياً',
        subtitle: 'إصدار المرحلة الرابعة',
        articleBody: 'محتوى عربي محفوظ بشكل دائم في قاعدة البيانات المحلية.',
        isFeatured: true,
        isExclusive: true
      }
    });
    assert.strictEqual(itemCreate.status, 201);
    const itemId = itemCreate.json.item.id;

    const itemEdit = await httpRequest({
      port: port1,
      method: 'PUT',
      reqPath: `/api/admin/items/${itemId}`,
      headers: adminAuthHeaders,
      body: { customTitle: 'دليل مجلة الكامل الشامل (محدّث)', isFeatured: true }
    });
    assert.strictEqual(itemEdit.status, 200);
    assert.strictEqual(itemEdit.json.item.title, 'دليل مجلة الكامل الشامل (محدّث)');

    // 7. Library Paths CRUD + System path rejection
    const blockedLibPath = await httpRequest({
      port: port1,
      method: 'POST',
      reqPath: '/api/admin/library-paths',
      headers: adminAuthHeaders,
      body: { label: 'نظام', diskPath: 'C:\\Windows\\System32' }
    });
    assert.strictEqual(blockedLibPath.status, 403, 'Windows system path must be blocked in library_paths');

    const lpCreate = await httpRequest({
      port: port1,
      method: 'POST',
      reqPath: '/api/admin/library-paths',
      headers: adminAuthHeaders,
      body: { label: 'مكتبة الاختبار المحلية', diskPath: tmpMediaDir, sectionId: sec1Id, mediaType: 'movies' }
    });
    assert.strictEqual(lpCreate.status, 201);
    const lpId = lpCreate.json.id;

    const lpUpdate = await httpRequest({
      port: port1,
      method: 'PUT',
      reqPath: `/api/admin/library-paths/${lpId}`,
      headers: adminAuthHeaders,
      body: { label: 'مكتبة الوثائقيات المعتمدة', autoScan: false }
    });
    assert.strictEqual(lpUpdate.status, 200);

    // 8. Magazine & Server Settings + Port Selection & Busy-Port Verification
    const settingsBefore = await httpRequest({ port: port1, reqPath: '/api/admin/settings', headers: adminAuthHeaders });
    assert.strictEqual(settingsBefore.status, 200);
    assert.ok(Array.isArray(settingsBefore.json.runtime?.suggestedPorts), 'Runtime must expose suggestedPorts');
    assert.ok(settingsBefore.json.runtime.suggestedPorts.includes(3000), 'Suggested ports must include 3000');
    assert.ok(settingsBefore.json.runtime.suggestedPorts.includes(8080), 'Suggested ports must include 8080');
    assert.ok(settingsBefore.json.runtime.activeUrls?.sectionsUrl?.endsWith('/admin/sections'), 'Active URLs must include /admin/sections');

    // Occupy a real ephemeral TCP port to verify busy-port detection (409 PORT_IN_USE)
    const blockerServer = net.createServer();
    await new Promise((resolve) => blockerServer.listen(0, '0.0.0.0', resolve));
    const busyPort = blockerServer.address().port;

    // Also reserve and release a guaranteed-free port (never hardcoding port 80)
    const freeProbe = net.createServer();
    await new Promise((resolve) => freeProbe.listen(0, '0.0.0.0', resolve));
    const freeTestPort = freeProbe.address().port;
    await new Promise((resolve) => freeProbe.close(resolve));

    try {
      const busyCheck = await httpRequest({
        port: port1,
        method: 'POST',
        reqPath: '/api/admin/port/check',
        headers: adminAuthHeaders,
        body: { port: busyPort, host: '10.10.10.10', bindHost: '0.0.0.0' }
      });
      assert.strictEqual(busyCheck.status, 200);
      assert.strictEqual(busyCheck.json.available, false, 'Occupied port must be reported unavailable');

      const busySave = await httpRequest({
        port: port1,
        method: 'PUT',
        reqPath: '/api/admin/settings',
        headers: adminAuthHeaders,
        body: { server_host: '10.10.10.10', server_bind_host: '0.0.0.0', server_port: String(busyPort) }
      });
      assert.strictEqual(busySave.status, 409, 'Saving an occupied port must be blocked with 409');
      assert.strictEqual(busySave.json.error, 'PORT_IN_USE');

      const invalidPortSave = await httpRequest({
        port: port1,
        method: 'PUT',
        reqPath: '/api/admin/settings',
        headers: adminAuthHeaders,
        body: { server_port: '22' }
      });
      assert.strictEqual(invalidPortSave.status, 400, 'Privileged non-80 port (22) must be rejected with 400');

      const freeCheck = await httpRequest({
        port: port1,
        method: 'POST',
        reqPath: '/api/admin/port/check',
        headers: adminAuthHeaders,
        body: { port: freeTestPort, host: '10.10.10.10', bindHost: '0.0.0.0' }
      });
      assert.strictEqual(freeCheck.status, 200);
      assert.strictEqual(freeCheck.json.available, true, 'Free port must be reported available');
      assert.strictEqual(freeCheck.json.urls.mainUrl, `http://10.10.10.10:${freeTestPort}`);
      assert.strictEqual(freeCheck.json.urls.adminUrl, `http://10.10.10.10:${freeTestPort}/admin`);
      assert.strictEqual(freeCheck.json.urls.sectionsUrl, `http://10.10.10.10:${freeTestPort}/admin/sections`);
    } finally {
      await new Promise((resolve) => blockerServer.close(resolve));
    }

    const settingsUpdate = await httpRequest({
      port: port1,
      method: 'PUT',
      reqPath: '/api/admin/settings',
      headers: adminAuthHeaders,
      body: {
        site_name: 'مجلة الكامل - اختبار الثبات',
        server_host: '10.10.10.10',
        server_bind_host: '0.0.0.0',
        server_port: String(freeTestPort),
        default_theme: 'dark'
      }
    });
    assert.strictEqual(settingsUpdate.status, 200);
    assert.strictEqual(settingsUpdate.json.port, freeTestPort);
    assert.strictEqual(settingsUpdate.json.urls.sectionsUrl, `http://10.10.10.10:${freeTestPort}/admin/sections`);

    // 9. Watch History & Activity Logs
    const secViewRes = await httpRequest({ port: port1, method: 'POST', reqPath: `/api/library/section/${sec1Id}/view` });
    assert.strictEqual(secViewRes.status, 200);
    const itemViewRes = await httpRequest({ port: port1, method: 'POST', reqPath: `/api/library/item/${itemId}/view` });
    assert.strictEqual(itemViewRes.status, 200);

    const watchHistRes = await httpRequest({ port: port1, reqPath: '/api/admin/watch-history', headers: adminAuthHeaders });
    assert.strictEqual(watchHistRes.status, 200);
    assert.ok(watchHistRes.json.history.length >= 2, 'Watch history must record section browse & item view');

    const eventsRes = await httpRequest({ port: port1, reqPath: '/api/admin/events', headers: adminAuthHeaders });
    assert.strictEqual(eventsRes.status, 200);
    assert.ok(eventsRes.json.logs.length >= 5, 'Activity logs must record admin actions');

    // 10. Database Backup Snapshot + Download + Delete Data + Validated Restore
    const createSnap = await httpRequest({
      port: port1,
      method: 'POST',
      reqPath: '/api/admin/database/backups',
      headers: adminAuthHeaders,
      body: { label: 'before-delete' }
    });
    assert.strictEqual(createSnap.status, 201);
    const snapName = createSnap.json.snapshot.name;
    assert.ok(snapName.endsWith('.db'));

    const dlSnap = await httpRequest({
      port: port1,
      reqPath: `/api/admin/database/backups/${encodeURIComponent(snapName)}/download`,
      headers: adminAuthHeaders
    });
    assert.strictEqual(dlSnap.status, 200);
    assert.strictEqual(dlSnap.raw.subarray(0, 15).toString('ascii'), 'SQLite format 3', 'Backup file must be valid SQLite');

    // Now delete the item, section, and library path to prove restore really brings them back!
    const delItem = await httpRequest({ port: port1, method: 'DELETE', reqPath: `/api/admin/items/${itemId}`, headers: adminAuthHeaders });
    assert.strictEqual(delItem.status, 200);
    const delSec = await httpRequest({ port: port1, method: 'DELETE', reqPath: `/api/admin/sections/${sec1Id}`, headers: adminAuthHeaders });
    assert.strictEqual(delSec.status, 200);
    const delLp = await httpRequest({ port: port1, method: 'DELETE', reqPath: `/api/admin/library-paths/${lpId}`, headers: adminAuthHeaders });
    assert.strictEqual(delLp.status, 200);

    // Verify they are deleted
    const checkDeletedItem = await httpRequest({ port: port1, reqPath: `/api/library/item/${itemId}` });
    assert.strictEqual(checkDeletedItem.status, 404, 'Deleted item should return 404 before restore');

    // Reject corrupted non-SQLite file restore gracefully
    const badRestore = await httpRequest({
      port: port1,
      method: 'POST',
      reqPath: '/api/admin/database/restore',
      headers: adminAuthHeaders,
      body: { backupBase64: Buffer.from('not-a-valid-sqlite-database').toString('base64'), fileName: 'corrupt.db' }
    });
    assert.strictEqual(badRestore.status, 400, 'Corrupted backup upload must be rejected with 400');

    // Restore from saved snapshot
    const restoreSnap = await httpRequest({
      port: port1,
      method: 'POST',
      reqPath: '/api/admin/database/restore',
      headers: adminAuthHeaders,
      body: { backupName: snapName }
    });
    assert.strictEqual(restoreSnap.status, 200, `Restore failed: ${restoreSnap.body}`);
    assert.ok(restoreSnap.json.safetyBackupName.includes('pre-restore-'), 'Restore must create automatic pre-restore safety backup');

    // Confirm deleted item, section, and library path are ALL restored!
    const restoredItem = await httpRequest({ port: port1, reqPath: `/api/library/item/${itemId}` });
    assert.strictEqual(restoredItem.status, 200, 'Deleted item must be restored from backup');
    assert.strictEqual(restoredItem.json.item.title, 'دليل مجلة الكامل الشامل (محدّث)');

    const restoredLp = await httpRequest({ port: port1, reqPath: '/api/admin/library-paths', headers: adminAuthHeaders });
    assert.ok(restoredLp.json.paths.some((p) => p.label === 'مكتبة الوثائقيات المعتمدة'), 'Deleted library path must be restored');

    // Also verify Base64 upload restore works
    const restoreUpload = await httpRequest({
      port: port1,
      method: 'POST',
      reqPath: '/api/admin/database/restore',
      headers: adminAuthHeaders,
      body: { backupBase64: dlSnap.raw.toString('base64'), fileName: 'uploaded-check.db' }
    });
    assert.strictEqual(restoreUpload.status, 200, 'Base64 .db upload restore must succeed');

    // =========================================================================
    // Boot #2: Full Server Stop & Restart Persistence Verification
    // =========================================================================
    await instance.close();
    instance = null;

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
    const port2 = instance.port;

    // Login after restart using persisted scrypt-hashed admin account
    const relogin = await httpRequest({
      port: port2,
      method: 'POST',
      reqPath: '/api/admin/auth/login',
      body: { username: 'chiefadmin', password: adminPassword }
    });
    assert.strictEqual(relogin.status, 200, 'Admin account must survive full server restart');
    const headers2 = {
      Authorization: `Bearer ${relogin.json.token}`,
      'X-Requested-With': 'XMLHttpRequest'
    };

    // Verify sections, items, settings, library paths, users, and watch history all survived restart!
    const afterRestartItem = await httpRequest({ port: port2, reqPath: `/api/library/item/${itemId}` });
    assert.strictEqual(afterRestartItem.status, 200);
    assert.strictEqual(afterRestartItem.json.item.title, 'دليل مجلة الكامل الشامل (محدّث)');

    const afterRestartSettings = await httpRequest({ port: port2, reqPath: '/api/admin/settings', headers: headers2 });
    assert.strictEqual(afterRestartSettings.json.settings.site_name, 'مجلة الكامل - اختبار الثبات');

    const afterRestartUsers = await httpRequest({ port: port2, reqPath: '/api/admin/users', headers: headers2 });
    assert.strictEqual(afterRestartUsers.json.users.length, 3, 'All 3 users (admin, editor, viewer) must persist across restart');

    const afterRestartLp = await httpRequest({ port: port2, reqPath: '/api/admin/library-paths', headers: headers2 });
    assert.ok(afterRestartLp.json.paths.some((p) => p.label === 'مكتبة الوثائقيات المعتمدة'));

    const afterRestartWatch = await httpRequest({ port: port2, reqPath: '/api/admin/watch-history', headers: headers2 });
    assert.ok(afterRestartWatch.json.history.length >= 2, 'Watch history must persist across restart');

    const afterRestartBackups = await httpRequest({ port: port2, reqPath: '/api/admin/database/backups', headers: headers2 });
    assert.ok(afterRestartBackups.json.snapshots.length >= 2, 'Saved backups & pre-restore snapshots must persist');

    // 9. Verify VLC / MX Player Removal & Unified Video Sizing / Fullscreen CSS
    const publicDir = path.join(__dirname, '..', 'public');
    const indexHtmlSrc = fs.readFileSync(path.join(publicDir, 'index.html'), 'utf8');
    const magJsSrc = fs.readFileSync(path.join(publicDir, 'assets', 'js', 'magazine.js'), 'utf8');
    const magCssSrc = fs.readFileSync(path.join(publicDir, 'assets', 'css', 'magazine.css'), 'utf8');
    for (const [fname, content] of [['index.html', indexHtmlSrc], ['magazine.js', magJsSrc], ['magazine.css', magCssSrc]]) {
      assert.ok(!/vlc:\/\/|intent:\/\/|btn-vlc|btn-mx|MX Player|com\.mxtech\.videoplayer/i.test(content), `${fname} must not contain VLC or MX Player links/buttons`);
    }
    assert.ok(magCssSrc.includes('aspect-ratio: 16 / 9'), 'Video player CSS must enforce 16:9 aspect-video sizing');
    assert.ok(magCssSrc.includes('max-height: 70vh'), 'Video player CSS must cap height at 70vh');
    assert.ok(magCssSrc.includes('object-fit: contain'), 'Video player CSS must preserve object-fit: contain');
    assert.ok(magCssSrc.includes('.live-player-shell'), 'Live stream player must share unified video sizing & fullscreen shell');

    // 10. Real Server-Side Speed Throttling Verification (Stream Range 206 + Direct Download + Item Override + Unlimited + Speed Test)
    const throttledFilePath = path.join(tmpMediaDir, 'throttle-sample.mp4');
    const sampleBuf = crypto.randomBytes(160 * 1024); // 160 KB real binary payload
    fs.writeFileSync(throttledFilePath, sampleBuf);

    // Ensure section has tmpMediaDir authorized & set stream=128 KB/s, download=96 KB/s
    const speedSecUpd = await httpRequest({
      port: port2,
      method: 'PUT',
      reqPath: `/api/admin/sections/${sec1Id}`,
      headers: headers2,
      body: {
        scanPaths: [tmpMediaDir],
        streamSpeedKbps: 128,
        downloadSpeedKbps: 96,
        allowDownloads: true
      }
    });
    assert.strictEqual(speedSecUpd.status, 200);
    assert.strictEqual(speedSecUpd.json.section.streamSpeedKbps, 128);
    assert.strictEqual(speedSecUpd.json.section.downloadSpeedKbps, 96);
    assert.strictEqual(speedSecUpd.json.section.effectiveStreamSpeedKbps, 128);
    assert.strictEqual(speedSecUpd.json.section.effectiveDownloadSpeedKbps, 96);

    const mediaItemRes = await httpRequest({
      port: port2,
      method: 'POST',
      reqPath: '/api/admin/items',
      headers: headers2,
      body: {
        sectionId: sec1Id,
        itemType: 'video',
        title: 'فيديو اختبار تقييد السرعة',
        fullPath: throttledFilePath
      }
    });
    assert.strictEqual(mediaItemRes.status, 201, `Create test video item failed: ${mediaItemRes.body}`);
    const speedItemId = mediaItemRes.json.item.id;

    const timedBinaryFetch = (reqPath, extraHeaders = {}) => new Promise((resolve, reject) => {
      const started = process.hrtime.bigint();
      const req = http.request(
        { hostname: '127.0.0.1', port: port2, path: reqPath, method: 'GET', headers: extraHeaders },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
            resolve({
              status: res.statusCode,
              headers: res.headers,
              buffer: Buffer.concat(chunks),
              elapsedMs
            });
          });
          res.on('error', reject);
        }
      );
      req.on('error', reject);
      req.end();
    });

    // 10a. Throttled HTTP Range 206 streaming (128 KB @ 128 KB/s => ~900ms, never instant)
    const rangeRes = await timedBinaryFetch(`/stream/item/${speedItemId}`, { Range: 'bytes=0-131071' });
    assert.strictEqual(rangeRes.status, 206, 'Throttled Range stream must return 206 Partial Content');
    assert.strictEqual(rangeRes.buffer.length, 131072, 'Throttled Range stream must deliver exact byte range without premature close');
    assert.ok(rangeRes.buffer.equals(sampleBuf.subarray(0, 131072)), 'Range bytes must match source file byte-for-byte');
    assert.strictEqual(rangeRes.headers['x-speed-limit-kbps'], '128');
    assert.strictEqual(rangeRes.headers['x-speed-limit-source'], 'section');
    assert.ok(rangeRes.elapsedMs >= 650, `Expected throttled Range 206 stream >= 650ms, got ${rangeRes.elapsedMs.toFixed(1)}ms`);

    // 10b. Seeking inside throttled stream (offset Range 206)
    const seekRes = await timedBinaryFetch(`/stream/item/${speedItemId}`, { Range: 'bytes=65536-98303' });
    assert.strictEqual(seekRes.status, 206);
    assert.strictEqual(seekRes.buffer.length, 32768);
    assert.ok(seekRes.buffer.equals(sampleBuf.subarray(65536, 98304)), 'Seek range must match exact byte slice');

    // 10c. Throttled Direct Download (96 KB @ 96 KB/s => ~900ms)
    const dlRes = await timedBinaryFetch(`/download/item/${speedItemId}`, { Range: 'bytes=0-98303' });
    assert.strictEqual(dlRes.status, 206);
    assert.strictEqual(dlRes.buffer.length, 98304);
    assert.ok(dlRes.buffer.equals(sampleBuf.subarray(0, 98304)), 'Download bytes must match source file');
    assert.strictEqual(dlRes.headers['x-speed-limit-kbps'], '96');
    assert.strictEqual(dlRes.headers['x-speed-limit-mode'], 'download');
    assert.ok(dlRes.elapsedMs >= 650, `Expected throttled download >= 650ms, got ${dlRes.elapsedMs.toFixed(1)}ms`);

    // 10d. Admin /api/admin/sections/:id/speed-test endpoint
    const adminSpeedTest = await timedBinaryFetch(`/api/admin/sections/${sec1Id}/speed-test?mode=stream&bytes=65536`, headers2);
    assert.strictEqual(adminSpeedTest.status, 200);
    assert.strictEqual(adminSpeedTest.buffer.length, 65536);
    assert.strictEqual(adminSpeedTest.headers['x-speed-limit-kbps'], '128');

    // 10e. Per-item speed override
    const itemSpeedUpd = await httpRequest({
      port: port2,
      method: 'PUT',
      reqPath: `/api/admin/items/${speedItemId}`,
      headers: headers2,
      body: { streamSpeedKbps: 256, downloadSpeedKbps: 0 }
    });
    assert.strictEqual(itemSpeedUpd.status, 200);
    const itemOverrideRes = await timedBinaryFetch(`/stream/item/${speedItemId}`, { Range: 'bytes=0-32767' });
    assert.strictEqual(itemOverrideRes.status, 206);
    assert.strictEqual(itemOverrideRes.headers['x-speed-limit-kbps'], '256');
    assert.strictEqual(itemOverrideRes.headers['x-speed-limit-source'], 'item');

    // 10f. Reset to 0 => Unlimited full speed
    await httpRequest({
      port: port2,
      method: 'PUT',
      reqPath: `/api/admin/items/${speedItemId}`,
      headers: headers2,
      body: { streamSpeedKbps: 0, downloadSpeedKbps: 0 }
    });
    await httpRequest({
      port: port2,
      method: 'PUT',
      reqPath: `/api/admin/sections/${sec1Id}`,
      headers: headers2,
      body: { streamSpeedKbps: 0, downloadSpeedKbps: 0 }
    });
    const unlimitedRes = await timedBinaryFetch(`/download/item/${speedItemId}`);
    assert.strictEqual(unlimitedRes.status, 200);
    assert.strictEqual(unlimitedRes.buffer.length, sampleBuf.length);
    assert.strictEqual(unlimitedRes.headers['x-speed-limit-kbps'], '0');
    assert.strictEqual(unlimitedRes.headers['x-speed-limit-source'], 'unlimited');
    assert.ok(unlimitedRes.elapsedMs < 400, `Expected unlimited transfer < 400ms, got ${unlimitedRes.elapsedMs.toFixed(1)}ms`);

    console.log('✅ Phase 4 DB & Admin tests passed (Auth/scrypt/HttpOnly, RBAC, CRUD, Reorder, Library Paths, Watch History, Backup & Restore, Speed Throttling, Restart Persistence)');
  } finally {
    if (instance) {
      await instance.close();
    }
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch (_e) { /* ignore */ }
  }
}

runPhase4Tests().catch((err) => {
  console.error('❌ Phase 4 DB & Admin test failed:', err);
  process.exit(1);
});
