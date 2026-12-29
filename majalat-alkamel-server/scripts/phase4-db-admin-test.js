'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');

const { startServer } = require('../server');
const { createZipBuffer, readZipEntries } = require('../lib/zip-archive');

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
  const tmpUploadsDir = path.join(tmpDir, 'uploads');
  const tmpPostersDir = path.join(tmpUploadsDir, 'posters');
  fs.mkdirSync(tmpMediaDir, { recursive: true });
  fs.mkdirSync(tmpPostersDir, { recursive: true });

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
      uploadsDir: tmpUploadsDir,
      postersDir: tmpPostersDir,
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

    // 10. Database Backup Snapshot (ZIP-Only) + Download + Delete Data + Validated Restore
    const rejectDbFmt = await httpRequest({
      port: port1,
      method: 'POST',
      reqPath: '/api/admin/database/backups',
      headers: adminAuthHeaders,
      body: { label: 'legacy-db-attempt', format: 'db' }
    });
    assert.strictEqual(rejectDbFmt.status, 400, 'format=db backup creation must be rejected with 400');

    const createSnap = await httpRequest({
      port: port1,
      method: 'POST',
      reqPath: '/api/admin/database/backups',
      headers: adminAuthHeaders,
      body: { label: 'before-delete' }
    });
    assert.strictEqual(createSnap.status, 201);
    const snapName = createSnap.json.snapshot.name;
    assert.ok(snapName.endsWith('.zip'), `Backup snapshot must be .zip, got ${snapName}`);

    const dlSnap = await httpRequest({
      port: port1,
      reqPath: `/api/admin/database/backups/${encodeURIComponent(snapName)}/download`,
      headers: adminAuthHeaders
    });
    assert.strictEqual(dlSnap.status, 200);
    assert.strictEqual(dlSnap.raw.readUInt32LE(0), 0x04034b50, 'Backup file must be valid ZIP');
    const snapEntries = readZipEntries(dlSnap.raw);
    const snapDbEntry = snapEntries.find((e) => e.name === 'db/magazine.db');
    assert.ok(snapDbEntry, 'Exported ZIP backup must contain db/magazine.db');
    const snapSqliteBytes = snapDbEntry.data;
    assert.strictEqual(snapSqliteBytes.subarray(0, 15).toString('ascii'), 'SQLite format 3', 'Embedded db/magazine.db must be valid SQLite');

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

    // Reject .db / corrupted upload restore gracefully with 400
    const badRestore = await httpRequest({
      port: port1,
      method: 'POST',
      reqPath: '/api/admin/database/restore',
      headers: adminAuthHeaders,
      body: { backupBase64: snapSqliteBytes.toString('base64'), fileName: 'legacy.db' }
    });
    assert.strictEqual(badRestore.status, 400, 'Raw .db backup upload must be rejected with 400');

    // Restore from saved ZIP snapshot
    const restoreSnap = await httpRequest({
      port: port1,
      method: 'POST',
      reqPath: '/api/admin/database/restore',
      headers: adminAuthHeaders,
      body: { backupName: snapName }
    });
    assert.strictEqual(restoreSnap.status, 200, `Restore failed: ${restoreSnap.body}`);
    assert.ok(
      restoreSnap.json.safetyBackupName.startsWith('pre-restore-') && restoreSnap.json.safetyBackupName.endsWith('.zip'),
      `Restore must create automatic pre-restore-*.zip safety backup, got ${restoreSnap.json.safetyBackupName}`
    );

    // Confirm deleted item, section, and library path are ALL restored!
    const restoredItem = await httpRequest({ port: port1, reqPath: `/api/library/item/${itemId}` });
    assert.strictEqual(restoredItem.status, 200, 'Deleted item must be restored from backup');
    assert.strictEqual(restoredItem.json.item.title, 'دليل مجلة الكامل الشامل (محدّث)');

    const restoredLp = await httpRequest({ port: port1, reqPath: '/api/admin/library-paths', headers: adminAuthHeaders });
    assert.ok(restoredLp.json.paths.some((p) => p.label === 'مكتبة الوثائقيات المعتمدة'), 'Deleted library path must be restored');

    // Also verify Base64 ZIP upload restore works
    const restoreUpload = await httpRequest({
      port: port1,
      method: 'POST',
      reqPath: '/api/admin/database/restore',
      headers: adminAuthHeaders,
      body: { backupBase64: dlSnap.raw.toString('base64'), fileName: 'uploaded-check.zip' }
    });
    assert.strictEqual(restoreUpload.status, 200, 'Base64 .zip upload restore must succeed');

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
      uploadsDir: tmpUploadsDir,
      postersDir: tmpPostersDir,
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
    assert.ok(/magazine\.js\?v=/.test(indexHtmlSrc) && /magazine\.css\?v=/.test(indexHtmlSrc), 'index.html must include cache-busting query versions for magazine.js and magazine.css');
    const jsAssetRes = await httpRequest({ port: port2, reqPath: '/assets/js/magazine.js' });
    assert.strictEqual(jsAssetRes.status, 200);
    assert.ok(String(jsAssetRes.headers['cache-control'] || '').includes('no-cache'), 'magazine.js must send Cache-Control: no-cache to prevent stale VLC/MX buttons');
    const adminHtmlRes = await httpRequest({ port: port2, reqPath: '/admin' });
    assert.strictEqual(adminHtmlRes.status, 200);
    assert.ok(String(adminHtmlRes.headers['cache-control'] || '').includes('no-store'), '/admin must send Cache-Control: no-store');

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

    // =========================================================================
    // 11. Full ZIP Backup Export & Restore (Alkamel-Straha-Backup-*.zip + Legacy ZIP Archive + Zip Slip Security)
    // =========================================================================
    // Seed a valid 1x1 PNG poster into tmpPostersDir so ZIP export captures SecsImag/
    const tinyPng = Buffer.from(
      '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489' +
      '0000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
      'hex'
    );
    fs.writeFileSync(path.join(tmpPostersDir, 'sec-cover.png'), tinyPng);

    // 11a. Export & Save ZIP Backup via POST /api/admin/database/backups/zip
    const createZipSnap = await httpRequest({
      port: port2,
      method: 'POST',
      reqPath: '/api/admin/database/backups/zip',
      headers: headers2,
      body: { label: 'nightly' }
    });
    assert.strictEqual(createZipSnap.status, 201, `ZIP backup creation failed: ${createZipSnap.body}`);
    const zipSnapName = createZipSnap.json.snapshot.name;
    assert.ok(
      /^Alkamel-Straha-Backup-\d{4}-\d{2}-\d{2}(?:-[a-z0-9_-]+)?-\d+\.zip$/.test(zipSnapName),
      `ZIP backup filename must match Alkamel-Straha-Backup-YYYY-MM-DD-[label-]<id>.zip, got: ${zipSnapName}`
    );
    assert.strictEqual(createZipSnap.json.snapshot.format, 'zip');
    assert.ok(fs.existsSync(path.join(tmpBackupsDir, zipSnapName)), 'ZIP backup must be saved in backupsDir');

    // Download saved ZIP backup and inspect its internal archive structure
    const dlZipSnap = await httpRequest({
      port: port2,
      reqPath: `/api/admin/database/backups/${encodeURIComponent(zipSnapName)}/download`,
      headers: headers2
    });
    assert.strictEqual(dlZipSnap.status, 200);
    assert.strictEqual(dlZipSnap.raw.readUInt32LE(0), 0x04034b50, 'Downloaded ZIP must start with PK\\x03\\x04');
    const exportedEntries = readZipEntries(dlZipSnap.raw);
    const exportedNames = exportedEntries.map((e) => e.name);
    assert.ok(exportedNames.includes('db/estra7ah.json'), 'Exported ZIP must contain db/estra7ah.json');
    assert.ok(exportedNames.some((n) => n === 'SecsImag/' || n.startsWith('SecsImag/')), 'Exported ZIP must contain SecsImag/');
    assert.ok(exportedNames.some((n) => n === 'ExtsImage/' || n.startsWith('ExtsImage/')), 'Exported ZIP must contain ExtsImage/');
    const exportedJsonEntry = exportedEntries.find((e) => e.name === 'db/estra7ah.json');
    const exportedPayload = JSON.parse(exportedJsonEntry.data.toString('utf8'));
    assert.ok(Array.isArray(exportedPayload.sections) && exportedPayload.sections.length >= 2, 'Exported estra7ah.json must include sections');
    assert.ok(Array.isArray(exportedPayload.items) && exportedPayload.items.length >= 1, 'Exported estra7ah.json must include items');

    // 11b. Direct GET /api/admin/database/backup-zip download endpoint (no label -> Alkamel-Straha-Backup-YYYY-MM-DD-<id>.zip)
    const directZipDl = await httpRequest({
      port: port2,
      reqPath: '/api/admin/database/backup-zip',
      headers: headers2
    });
    assert.strictEqual(directZipDl.status, 200);
    assert.strictEqual(directZipDl.raw.readUInt32LE(0), 0x04034b50, 'GET /api/admin/database/backup-zip must return valid ZIP');
    assert.ok(
      /Alkamel-Straha-Backup-\d{4}-\d{2}-\d{2}-\d+\.zip/.test(String(directZipDl.headers['content-disposition'] || '')),
      `Direct ZIP download must use Alkamel-Straha-Backup-YYYY-MM-DD-<id>.zip, got: ${directZipDl.headers['content-disposition']}`
    );

    // 11c. Reject Zip Slip / Path Traversal archive cleanly with 400
    // Build raw malicious ZIP manually (bypassing createZipBuffer validation) with "../../evil-escape.txt"
    const evilName = Buffer.from('../../evil-escape.txt', 'utf8');
    const evilData = Buffer.from('pwned', 'utf8');
    const evilLfh = Buffer.alloc(30);
    evilLfh.writeUInt32LE(0x04034b50, 0);
    evilLfh.writeUInt16LE(20, 4);
    evilLfh.writeUInt16LE(0x0800, 6);
    evilLfh.writeUInt16LE(0, 8);
    evilLfh.writeUInt32LE(0x1327c3d9, 14);
    evilLfh.writeUInt32LE(evilData.length, 18);
    evilLfh.writeUInt32LE(evilData.length, 22);
    evilLfh.writeUInt16LE(evilName.length, 26);
    const evilCdOffset = evilLfh.length + evilName.length + evilData.length;
    const evilCdh = Buffer.alloc(46);
    evilCdh.writeUInt32LE(0x02014b50, 0);
    evilCdh.writeUInt16LE(20, 4);
    evilCdh.writeUInt16LE(20, 6);
    evilCdh.writeUInt16LE(0x0800, 8);
    evilCdh.writeUInt16LE(0, 10);
    evilCdh.writeUInt32LE(0x1327c3d9, 16);
    evilCdh.writeUInt32LE(evilData.length, 20);
    evilCdh.writeUInt32LE(evilData.length, 24);
    evilCdh.writeUInt16LE(evilName.length, 28);
    evilCdh.writeUInt32LE(0, 42);
    const evilEocd = Buffer.alloc(22);
    evilEocd.writeUInt32LE(0x06054b50, 0);
    evilEocd.writeUInt16LE(1, 8);
    evilEocd.writeUInt16LE(1, 10);
    evilEocd.writeUInt32LE(evilCdh.length + evilName.length, 12);
    evilEocd.writeUInt32LE(evilCdOffset, 16);
    const zipSlipBuf = Buffer.concat([evilLfh, evilName, evilData, evilCdh, evilName, evilEocd]);

    const zipSlipRes = await httpRequest({
      port: port2,
      method: 'POST',
      reqPath: '/api/admin/database/restore',
      headers: {
        ...headers2,
        'Content-Type': 'application/octet-stream',
        'X-Backup-File-Name': encodeURIComponent('malicious-slip.zip')
      },
      body: zipSlipBuf
    });
    assert.strictEqual(zipSlipRes.status, 400, `Zip Slip archive MUST be rejected with 400, got ${zipSlipRes.status}: ${zipSlipRes.body}`);
    assert.strictEqual(fs.existsSync(path.resolve(tmpPostersDir, '../../evil-escape.txt')), false, 'Zip Slip must never write outside postersDir');

    // 11d. Reject invalid ZIP lacking db/estra7ah.json or SQLite .db
    const emptyInvalidZip = createZipBuffer([
      { name: 'random/readme.txt', data: Buffer.from('nothing useful here', 'utf8') }
    ]);
    const invalidZipRes = await httpRequest({
      port: port2,
      method: 'POST',
      reqPath: '/api/admin/database/restore',
      headers: {
        ...headers2,
        'Content-Type': 'application/octet-stream',
        'X-Backup-File-Name': encodeURIComponent('invalid-archive.zip')
      },
      body: emptyInvalidZip
    });
    assert.strictEqual(invalidZipRes.status, 400, 'ZIP without db/estra7ah.json or .db must be rejected with 400');

    // 11e. Restore legacy-format ZIP via raw binary upload (UTF-8 Arabic images + 0-byte note.text skipped safely + admin preserved)
    const legacyArchiveJson = {
      secs: [
        {
          id: 101,
          name: 'مسلسلات عربية قديمة',
          subtitle: 'أرشيف مستورد من نسخة سابقة',
          type: 'series',
          icon: '📺',
          image: 'بوستر-عربي.png',
          views: 42,
          children: [
            {
              id: 102,
              name: 'الموسم الأول',
              type: 'series',
              image: 'بوستر-عربي.png'
            }
          ]
        }
      ],
      exts: [
        {
          title: 'دليل الشبكة السريع',
          subtitle: 'إضافة مستوردة',
          url: 'http://10.10.10.10:3000/status',
          image: 'ext-icon.png',
          views: 15
        }
      ],
      liveChannels: [
        {
          name: 'قناة الاستراحة الإخبارية',
          stream_url: 'http://10.10.10.10:3000/live/news.m3u8',
          category: 'أخبار',
          is_active: 1
        }
      ],
      news: [
        {
          title: 'تم استيراد النسخة الاحتياطية بنجاح',
          body: 'خبر مستورد من db/estra7ah.json',
          is_active: 1
        }
      ],
      settings: {
        site_name: 'استراحة الكامل — نسخة مستعادة'
      }
    };

    const legacyZipBuf = createZipBuffer([
      { name: 'db/estra7ah.json', data: Buffer.from(JSON.stringify(legacyArchiveJson, null, 2), 'utf8') },
      { name: 'SecsImag/بوستر-عربي.png', data: tinyPng },
      { name: 'SecsImag/note.text', data: Buffer.alloc(0) },
      { name: 'ExtsImage/ext-icon.png', data: tinyPng },
      { name: 'ExtsImage/broken.png', data: Buffer.from('not-really-an-image', 'utf8') }
    ]);

    const legacyRestoreRes = await httpRequest({
      port: port2,
      method: 'POST',
      reqPath: '/api/admin/database/restore',
      headers: {
        ...headers2,
        'Content-Type': 'application/octet-stream',
        'X-Backup-File-Name': encodeURIComponent('Legacy-Straha-Backup-2026-12-22-1797904084.zip')
      },
      body: legacyZipBuf
    });
    assert.strictEqual(legacyRestoreRes.status, 200, `Legacy ZIP restore failed: ${legacyRestoreRes.body}`);
    assert.strictEqual(legacyRestoreRes.json.format, 'zip');
    assert.ok(legacyRestoreRes.json.safetyBackupName.includes('pre-restore-'), 'ZIP restore must create automatic pre-restore safety backup');
    assert.ok(legacyRestoreRes.json.sectionsImported >= 2, 'Legacy parent + nested sub-section must be imported');
    assert.ok(legacyRestoreRes.json.extensionsImported >= 1, 'Legacy Exts entries must be imported');
    assert.ok(legacyRestoreRes.json.imagesRestored >= 2, 'Valid SecsImag & ExtsImage PNGs must be copied');
    assert.ok(legacyRestoreRes.json.skippedFiles >= 2, 'Empty note.text & corrupt broken.png must be gracefully skipped');

    // Verify UTF-8 Arabic image & extension image were physically restored into postersDir
    assert.ok(fs.existsSync(path.join(tmpPostersDir, 'بوستر-عربي.png')), 'UTF-8 Arabic poster from SecsImag/ must exist in postersDir');
    assert.ok(fs.existsSync(path.join(tmpPostersDir, 'ext-icon.png')), 'Valid image from ExtsImage/ must exist in postersDir');
    assert.strictEqual(fs.existsSync(path.join(tmpPostersDir, 'note.text')), false, 'note.text must NOT be copied into postersDir');

    // Verify admin session & account survived ZIP restore without lockout!
    const postZipSections = await httpRequest({ port: port2, reqPath: '/api/admin/sections?all=1', headers: headers2 });
    assert.strictEqual(postZipSections.status, 200, 'Admin session must stay authenticated after ZIP restore');
    const importedParent = postZipSections.json.sections.find((s) => s.title === 'مسلسلات عربية قديمة');
    const importedChild = postZipSections.json.sections.find((s) => s.title === 'الموسم الأول');
    assert.ok(importedParent, 'Imported Arabic section from legacy ZIP must exist in DB');
    assert.ok(importedChild, 'Imported nested child section must exist in DB');
    assert.strictEqual(importedChild.parentId, importedParent.id, 'Imported nested child section must preserve parentId linkage');

    // 11e2. Restore nested-root-folder ZIP via application/x-zip-compressed without X-Backup-File-Name header
    // (Must detect ZIP by magic bytes, extract nested SecsImag/ & ExtsImage/, skip note.text, and NEVER throw SQLite error)
    const nestedZipBuf = createZipBuffer([
      { name: 'ArchiveRoot/db/estra7ah.json', data: Buffer.from(JSON.stringify(legacyArchiveJson, null, 2), 'utf8') },
      { name: 'ArchiveRoot/SecsImag/nested-sec-poster.png', data: tinyPng },
      { name: 'ArchiveRoot/SecsImag/note.text', data: Buffer.alloc(0) },
      { name: 'ArchiveRoot/ExtsImage/nested-ext-icon.png', data: tinyPng }
    ]);
    const nestedRestoreRes = await httpRequest({
      port: port2,
      method: 'POST',
      reqPath: '/api/admin/database/restore',
      headers: {
        ...headers2,
        'Content-Type': 'application/x-zip-compressed'
      },
      body: nestedZipBuf
    });
    assert.strictEqual(nestedRestoreRes.status, 200, `Nested-folder ZIP restore failed: ${nestedRestoreRes.body}`);
    assert.strictEqual(nestedRestoreRes.json.format, 'zip');
    assert.ok(nestedRestoreRes.json.imagesRestored >= 2, 'Nested SecsImag/ and ExtsImage/ images must be extracted');
    assert.ok(nestedRestoreRes.json.skippedFiles >= 1, 'Empty note.text inside nested folder must be skipped');
    assert.ok(fs.existsSync(path.join(tmpPostersDir, 'nested-sec-poster.png')), 'Nested SecsImag PNG must exist in postersDir');
    assert.ok(fs.existsSync(path.join(tmpPostersDir, 'nested-ext-icon.png')), 'Nested ExtsImage PNG must exist in postersDir');

    // 11e3. Reject empty/unmappable db/estra7ah.json cleanly with HTTP 400 (must NEVER report fake success or spawn pre-restore spam)
    const preFailList = await httpRequest({ port: port2, reqPath: '/api/admin/database/backups', headers: headers2 });
    const preFailPreRestoreCount = preFailList.json.snapshots.filter((s) => s.isPreRestore).length;
    const unmappableZipBuf = createZipBuffer([
      { name: 'db/estra7ah.json', data: Buffer.from(JSON.stringify({ empty: true, metadataOnly: 'hello' }), 'utf8') },
      { name: 'SecsImag/orphan-cover.png', data: tinyPng }
    ]);
    const unmappableRes = await httpRequest({
      port: port2,
      method: 'POST',
      reqPath: '/api/admin/database/restore',
      headers: {
        ...headers2,
        'Content-Type': 'application/octet-stream',
        'X-Backup-File-Name': encodeURIComponent('empty-estra7ah.zip')
      },
      body: unmappableZipBuf
    });
    assert.strictEqual(unmappableRes.status, 400, `Empty/unmappable estra7ah.json MUST be rejected with 400, got ${unmappableRes.status}: ${unmappableRes.body}`);
    const postFailList = await httpRequest({ port: port2, reqPath: '/api/admin/database/backups', headers: headers2 });
    const postFailPreRestoreCount = postFailList.json.snapshots.filter((s) => s.isPreRestore).length;
    assert.strictEqual(postFailPreRestoreCount, preFailPreRestoreCount, 'Failed ZIP restore must NOT create a new pre-restore safety file');

    // 11e4. Restore PascalCase + wrapped Data.Sections / SubSecs / Exts schema -> verify exact COUNT message & immediate public/admin visibility without restart
    const pascalArchiveJson = {
      Data: {
        Sections: [
          {
            SecID: 501,
            SecName: 'أفلام وثائقية مختارة',
            SecType: 'movies',
            SecImg: 'doc-cover',
            SortOrder: 1,
            SubSecs: [
              {
                SubSecID: 502,
                SubSecName: 'وثائقيات الطبيعة',
                SecType: 'movies',
                ImageName: 'doc-cover.png'
              }
            ]
          }
        ],
        Exts: [
          {
            ExtName: 'دليل البث السريع',
            Link: 'http://10.10.10.10:3000/status',
            ExtImg: 'doc-ext.png'
          }
        ]
      }
    };
    const pascalZipBuf = createZipBuffer([
      { name: 'db/estra7ah.json', data: Buffer.from(JSON.stringify(pascalArchiveJson, null, 2), 'utf8') },
      { name: 'SecsImag/doc-cover.png', data: tinyPng },
      { name: 'ExtsImage/doc-ext.png', data: tinyPng }
    ]);
    const pascalRestoreRes = await httpRequest({
      port: port2,
      method: 'POST',
      reqPath: '/api/admin/database/restore',
      headers: {
        ...headers2,
        'Content-Type': 'application/octet-stream',
        'X-Backup-File-Name': encodeURIComponent('Pascal-Archive-2026.zip')
      },
      body: pascalZipBuf
    });
    assert.strictEqual(pascalRestoreRes.status, 200, `PascalCase wrapped ZIP restore failed: ${pascalRestoreRes.body}`);
    assert.ok(pascalRestoreRes.json.sectionsCount >= 3, `Expected >= 3 verified sections in DB, got ${pascalRestoreRes.json.sectionsCount}`);
    assert.ok(pascalRestoreRes.json.itemsCount >= 1, `Expected >= 1 verified item in DB, got ${pascalRestoreRes.json.itemsCount}`);
    assert.ok(pascalRestoreRes.json.imagesRestored >= 2, `Expected >= 2 restored images, got ${pascalRestoreRes.json.imagesRestored}`);
    assert.ok(
      /^تمت الاستعادة:\s*\d+\s*قسم\s*\(\d+\s*رئيسي،\s*\d+\s*فرعي\)،\s*\d+\s*عنصر،\s*\d+\s*صورة/.test(String(pascalRestoreRes.json.message || '')),
      `Restore message must match detailed root/sub/item/image counts format, got: ${pascalRestoreRes.json.message}`
    );
    assert.strictEqual(pascalRestoreRes.json.orphanItemsCount, 0, 'PascalCase restore with valid sections must have 0 orphan items');

    const adminSecsImmediate = await httpRequest({ port: port2, reqPath: '/api/admin/sections?all=1', headers: headers2 });
    assert.strictEqual(adminSecsImmediate.status, 200);
    assert.ok(String(adminSecsImmediate.headers['cache-control'] || '').includes('no-store'), '/api/admin/sections must send Cache-Control: no-store');
    assert.ok(adminSecsImmediate.json.sections.some((s) => s.title === 'أفلام وثائقية مختارة'), 'Restored PascalCase parent section must appear immediately in /api/admin/sections');
    assert.ok(adminSecsImmediate.json.sections.some((s) => s.title === 'وثائقيات الطبيعة'), 'Restored PascalCase subsection must appear immediately in /api/admin/sections');
    assert.strictEqual(adminSecsImmediate.json.sections.some((s) => s.title === 'محتوى مستعاد'), false, 'Fake "محتوى مستعاد" must NOT be created when real sections exist and no orphan items exist');

    const publicSecsImmediate = await httpRequest({ port: port2, reqPath: '/api/library/sections' });
    assert.strictEqual(publicSecsImmediate.status, 200);
    assert.ok(String(publicSecsImmediate.headers['cache-control'] || '').includes('no-store'), '/api/library/sections must send Cache-Control: no-store');
    assert.ok(
      (publicSecsImmediate.json.flatSections || []).some((s) => s.title === 'أفلام وثائقية مختارة'),
      'Restored sections must appear immediately on public /api/library/sections without server restart'
    );

    // 11e4b. Real-world Estra7ahManager NDJSON backup with Windows folder `path` (MUST import real sections like أفلام/مسلسلات/رمضان 2025, NEVER dump into "محتوى مستعاد", and serve SecsImag/ poster!)
    const realEstra7ahNdjson = [
      JSON.stringify({ _id: 'sec1', name: 'أفلام', path: 'H:\\افلام', img: 'movies-poster.png', order: 1 }),
      JSON.stringify({ _id: 'sec2', name: 'مسلسلات', path: 'H:\\مسلسلات', img: 'series-poster.png', order: 2 }),
      JSON.stringify({ _id: 'sec3', name: 'رمضان 2025', path: 'H:\\مسلسلات\\رمضان 2025', parentId: 'sec2', order: 3 }),
      JSON.stringify({ _id: 'sec4', name: 'برامج تلفزيونية', path: 'H:\\برامج تلفزيونية', order: 4 }),
      JSON.stringify({ _id: 'sec5', name: 'مسرحيات', path: 'H:\\مسرحيات', order: 5 }),
      JSON.stringify({ _id: 'sec6', name: 'زوامل', path: 'H:\\زوامل', order: 6 }),
      JSON.stringify({ _id: 'sec7', name: 'تحميل تكتك', url: 'http://10.10.10.10:3000/tiktok', img: 'tiktok-poster.png', order: 7 }),
      JSON.stringify({ _id: 'sec8', name: 'مشعات أنور الشرفي', path: 'H:\\مشعات أنور الشرفي', order: 8 }),
      JSON.stringify({ _id: 'sec9', name: 'مضحكات', path: 'H:\\مضحكات', order: 9 })
    ].join('\n');
    const realEstra7ahZip = createZipBuffer([
      { name: 'db/estra7ah.json', data: Buffer.from(realEstra7ahNdjson, 'utf8') },
      { name: 'SecsImag/movies-poster.png', data: tinyPng },
      { name: 'SecsImag/series-poster.png', data: tinyPng },
      { name: 'SecsImag/tiktok-poster.png', data: tinyPng }
    ]);
    const realEstra7ahRes = await httpRequest({
      port: port2,
      method: 'POST',
      reqPath: '/api/admin/database/restore',
      headers: {
        ...headers2,
        'Content-Type': 'application/octet-stream',
        'X-Backup-File-Name': encodeURIComponent('Estra7ahManager-2026-12-22.zip')
      },
      body: realEstra7ahZip
    });
    assert.strictEqual(realEstra7ahRes.status, 200, `Real Estra7ahManager NDJSON restore failed: ${realEstra7ahRes.body}`);
    assert.strictEqual(realEstra7ahRes.json.sectionsCount, 9, `Expected all 9 real sections imported, got ${realEstra7ahRes.json.sectionsCount}`);
    assert.strictEqual(realEstra7ahRes.json.rootSectionsCount, 8, `Expected 8 root sections, got ${realEstra7ahRes.json.rootSectionsCount}`);
    assert.strictEqual(realEstra7ahRes.json.subSectionsCount, 1, `Expected 1 subfolder (رمضان 2025), got ${realEstra7ahRes.json.subSectionsCount}`);
    assert.strictEqual(realEstra7ahRes.json.orphanItemsCount, 0, 'Zero orphan items expected');
    assert.strictEqual(realEstra7ahRes.json.orphanWarning, '', 'No orphan warning expected');

    const estra7ahAdminSecs = await httpRequest({ port: port2, reqPath: '/api/admin/sections?all=1', headers: headers2 });
    const estra7ahTitles = estra7ahAdminSecs.json.sections.map((s) => s.title);
    for (const expectedTitle of ['أفلام', 'مسلسلات', 'رمضان 2025', 'برامج تلفزيونية', 'مسرحيات', 'زوامل', 'تحميل تكتك', 'مشعات أنور الشرفي', 'مضحكات']) {
      assert.ok(estra7ahTitles.includes(expectedTitle), `Expected original section "${expectedTitle}" in /api/admin/sections, got: ${estra7ahTitles.join(', ')}`);
    }
    assert.strictEqual(estra7ahTitles.includes('محتوى مستعاد'), false, 'Fake "محتوى مستعاد" must NOT appear for real Estra7ahManager backup');

    const moviesCard = estra7ahAdminSecs.json.sections.find((s) => s.title === 'أفلام');
    assert.strictEqual(moviesCard.hasPoster, true, 'Restored SecsImag/ poster must be resolved as hasPoster=true');
    const posterFetch = await httpRequest({ port: port2, reqPath: moviesCard.posterUrl });
    assert.strictEqual(posterFetch.status, 200, `Restored poster URL ${moviesCard.posterUrl} must return HTTP 200`);

    // 11e4c. True orphan item test -> ONLY creates "محتوى مستعاد" as last resort with clear orphanWarning
    const orphanZip = createZipBuffer([
      {
        name: 'db/estra7ah.json',
        data: Buffer.from(JSON.stringify({
          sections: [{ id: 1, name: 'أفلام عربية', path: 'H:\\افلام' }],
          items: [
            { id: 10, sectionId: 1, title: 'فيلم مرتبط', full_path: 'H:\\افلام\\a.mp4' },
            { id: 11, sectionId: 99999, title: 'عنصر بلا قسم', full_path: 'Z:\\unknown\\orphan.mp4' }
          ]
        }), 'utf8')
      }
    ]);
    const orphanRes = await httpRequest({
      port: port2,
      method: 'POST',
      reqPath: '/api/admin/database/restore',
      headers: {
        ...headers2,
        'Content-Type': 'application/octet-stream',
        'X-Backup-File-Name': encodeURIComponent('Orphan-Check.zip')
      },
      body: orphanZip
    });
    assert.strictEqual(orphanRes.status, 200, `Orphan check ZIP restore failed: ${orphanRes.body}`);
    assert.strictEqual(orphanRes.json.orphanItemsCount, 1, 'Expected exactly 1 orphan item reported');
    assert.ok(orphanRes.json.orphanWarning.includes('محتوى مستعاد'), 'Orphan warning must inform user about fallback section');

    // 11e5. Restore LokiJS-style collections array schema ({ collections: [{ name: 'Secs', data: [...] }] })
    const lokiArchiveJson = {
      collections: [
        {
          name: 'Secs',
          data: [
            { id: 701, title: 'ألعاب الشبكة المحلية', type: 'apps', image: 'loki-game.png' }
          ]
        },
        {
          name: 'Items',
          data: [
            { id: 801, section_id: 701, title: 'حزمة الألعاب الكلاسيكية', item_type: 'article', body: 'وصف' }
          ]
        }
      ]
    };
    const lokiZipBuf = createZipBuffer([
      { name: 'db/estra7ah.json', data: Buffer.from(JSON.stringify(lokiArchiveJson), 'utf8') },
      { name: 'SecsImag/loki-game.png', data: tinyPng }
    ]);
    const lokiRestoreRes = await httpRequest({
      port: port2,
      method: 'POST',
      reqPath: '/api/admin/database/restore',
      headers: {
        ...headers2,
        'Content-Type': 'application/octet-stream',
        'X-Backup-File-Name': encodeURIComponent('Loki-Archive.zip')
      },
      body: lokiZipBuf
    });
    assert.strictEqual(lokiRestoreRes.status, 200, `LokiJS collections ZIP restore failed: ${lokiRestoreRes.body}`);
    assert.ok(lokiRestoreRes.json.sectionsCount >= 1 && lokiRestoreRes.json.itemsCount >= 1, 'LokiJS restore must import both sections and items');
    assert.strictEqual(lokiRestoreRes.json.orphanItemsCount, 0);

    // 11f. Restore ZIP containing an embedded SQLite .db file (restoring back our earlier DB snapshot)
    const embeddedDbZip = createZipBuffer([
      { name: 'db/magazine.db', data: snapSqliteBytes }
    ]);
    const embeddedRestoreRes = await httpRequest({
      port: port2,
      method: 'POST',
      reqPath: '/api/admin/database/restore',
      headers: {
        ...headers2,
        'Content-Type': 'application/octet-stream',
        'X-Backup-File-Name': encodeURIComponent('Alkamel-Straha-Backup-2026-12-22-sqlite.zip')
      },
      body: embeddedDbZip
    });
    assert.strictEqual(embeddedRestoreRes.status, 200, `Embedded SQLite ZIP restore failed: ${embeddedRestoreRes.body}`);

    // Verify backup table classification (ZIP vs Safety ZIP) and pre-restore cap (<= 2)
    // (Using adminAuthHeaders from Boot #1 since snapSqliteBytes was taken during Boot #1)
    const finalBackupsList = await httpRequest({ port: port2, reqPath: '/api/admin/database/backups', headers: adminAuthHeaders });
    assert.strictEqual(finalBackupsList.status, 200);
    assert.ok(String(finalBackupsList.headers['cache-control'] || '').includes('no-store'), '/api/admin/database/backups must send Cache-Control: no-store');
    const savedZipEntry = finalBackupsList.json.snapshots.find((s) => s.name === zipSnapName);
    assert.ok(savedZipEntry, 'Backups list must include saved ZIP snapshot');
    assert.strictEqual(savedZipEntry.format, 'zip', 'Saved ZIP snapshot must have format=zip');
    assert.strictEqual(savedZipEntry.formatLabel, 'ZIP', 'Saved ZIP snapshot must have formatLabel=ZIP');
    assert.strictEqual(savedZipEntry.isPreRestore, false);

    const preRestoreEntries = finalBackupsList.json.snapshots.filter((s) => s.isPreRestore);
    assert.ok(preRestoreEntries.length >= 1 && preRestoreEntries.length <= 2, `Pre-restore safety backups must be capped to <= 2, got ${preRestoreEntries.length}`);
    assert.ok(
      preRestoreEntries.every((s) => s.formatLabel === 'نسخة أمان (ZIP)' && s.name.endsWith('.zip')),
      `Pre-restore entries must be .zip with formatLabel "نسخة أمان (ZIP)", got ${JSON.stringify(preRestoreEntries)}`
    );

    console.log('✅ Phase 4 DB & Admin tests passed (Auth/scrypt/HttpOnly, RBAC, CRUD, Reorder, Library Paths, Watch History, ZIP-Only Backup/Restore, PascalCase/LokiJS Mapping, Pre-Restore ZIP Cap, Zip Slip Protection, Speed Throttling, Restart Persistence)');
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
