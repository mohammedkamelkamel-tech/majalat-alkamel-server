'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const { startServer } = require('../server');
const { createDatabase } = require('../database');

// Valid 1x1 PNG for offline avatar upload test
const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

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

function assertCookieSecureAttributes(setCookieHeader, cookieName) {
  const list = Array.isArray(setCookieHeader) ? setCookieHeader : (setCookieHeader ? [setCookieHeader] : []);
  const found = list.find((item) => String(item).startsWith(`${cookieName}=`));
  assert.ok(found, `Expected Set-Cookie for ${cookieName}`);
  assert.ok(/HttpOnly/i.test(found), `Cookie ${cookieName} must be HttpOnly`);
  assert.ok(/SameSite=Lax/i.test(found), `Cookie ${cookieName} must set SameSite=Lax`);
}

async function loginMagazine(port, username, password, userAgent = 'Alkamel-LAN-Test/1.0') {
  const res = await httpRequest({
    port,
    method: 'POST',
    reqPath: '/api/auth/login',
    headers: { 'X-Requested-With': 'XMLHttpRequest', 'User-Agent': userAgent },
    body: { username, password, remember: true }
  });
  return res;
}

async function loginAdmin(port, username, password) {
  const res = await httpRequest({
    port,
    method: 'POST',
    reqPath: '/api/admin/auth/login',
    headers: { 'X-Requested-With': 'XMLHttpRequest', 'User-Agent': 'Alkamel-Admin-Test/1.0' },
    body: { username, password, remember: true }
  });
  return res;
}

const { createSafeTestTempDir } = require('./test-tmp');

async function runPhase8Tests() {
  const tmpDir = createSafeTestTempDir('alkamel-phase8-');
  const tmpDbPath = path.join(tmpDir, 'magazine.db');
  const tmpBackupsDir = path.join(tmpDir, 'backups');
  const tmpMediaDir = path.join(tmpDir, 'media');
  fs.mkdirSync(tmpMediaDir, { recursive: true });

  const mediaA = path.join(tmpMediaDir, 'section_a_clip.mp4');
  const mediaB = path.join(tmpMediaDir, 'section_b_secret.mp4');
  fs.writeFileSync(mediaA, Buffer.alloc(2048, 0x41));
  fs.writeFileSync(mediaB, Buffer.alloc(2048, 0x42));

  const adminPassword = `Adm-${crypto.randomBytes(6).toString('hex')}`;
  const modPassword = `Mod-${crypto.randomBytes(6).toString('hex')}`;
  const userAPassword = `UsrA-${crypto.randomBytes(6).toString('hex')}`;
  const userANewPassword = `UsrA-New-${crypto.randomBytes(6).toString('hex')}`;
  const userAllPassword = `UsrAll-${crypto.randomBytes(6).toString('hex')}`;

  const createdAvatarFiles = [];
  const avatarsDir = path.join(__dirname, '..', 'uploads', 'avatars');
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

    // ----------------------------------------------------------------------
    // 1. Setup Admin Account + Verify Secure Password Hashing (scrypt) & Cookies
    // ----------------------------------------------------------------------
    const setupRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/admin/auth/setup',
      headers: { 'X-Requested-With': 'XMLHttpRequest' },
      body: { username: 'admin', displayName: 'المدير العام', password: adminPassword, remember: true }
    });
    assert.strictEqual(setupRes.status, 201, `Setup failed: ${setupRes.body}`);
    assertCookieSecureAttributes(setupRes.headers['set-cookie'], 'alkamel_admin_sid');
    assert.ok(!setupRes.body.includes(adminPassword), 'Plaintext password must never appear in response');
    assert.ok(!setupRes.body.includes('password_hash'), 'Password hash must never leak in API response');

    const adminCookie = extractCookiePair(setupRes.headers['set-cookie'], 'alkamel_admin_sid');
    let adminHdrs = { Cookie: adminCookie, 'X-Requested-With': 'XMLHttpRequest' };

    // Verify stored hash in SQLite is a 128-hex scrypt digest with 32-hex random salt (not plaintext)
    const wasmPath = path.join(__dirname, '..', 'node_modules', 'sql.js', 'dist', 'sql-wasm.wasm');
    const inspectDb = await createDatabase(tmpDbPath, wasmPath);
    const adminDbRow = inspectDb.prepare("SELECT password_salt, password_hash FROM admin_users WHERE username = 'admin'").get();
    assert.ok(adminDbRow && /^[0-9a-f]{32}$/i.test(adminDbRow.password_salt), 'Salt should be 16-byte hex');
    assert.ok(adminDbRow && /^[0-9a-f]{128}$/i.test(adminDbRow.password_hash), 'Hash should be 64-byte scrypt hex');
    assert.notStrictEqual(adminDbRow.password_hash, adminPassword, 'Password must be hashed, never plaintext');
    inspectDb.close();

    // ----------------------------------------------------------------------
    // 2. Create 2 Distinct Sections (Section A + Sub A, Section B) + Items for Access Control
    // ----------------------------------------------------------------------
    const secARes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/admin/sections',
      headers: adminHdrs,
      body: { name: 'قسم تقنية مسموح', sectionType: 'video', scanPaths: [tmpMediaDir], autoScanEnabled: false, allowDownloads: true }
    });
    assert.strictEqual(secARes.status, 201, `Create Section A failed: ${secARes.body}`);
    const secAId = secARes.json.section.id;

    const secASubRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/admin/sections',
      headers: adminHdrs,
      body: { name: 'فرع التقنية', parentId: secAId, sectionType: 'articles', autoScanEnabled: false }
    });
    assert.strictEqual(secASubRes.status, 201, `Create Sub A failed: ${secASubRes.body}`);
    const secASubId = secASubRes.json.section.id;

    const secBRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/admin/sections',
      headers: adminHdrs,
      body: { name: 'قسم خاص مقيد', sectionType: 'video', scanPaths: [tmpMediaDir], autoScanEnabled: false, allowDownloads: true }
    });
    assert.strictEqual(secBRes.status, 201, `Create Section B failed: ${secBRes.body}`);
    const secBId = secBRes.json.section.id;

    const itemARes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/admin/items',
      headers: adminHdrs,
      body: { sectionId: secAId, title: 'فيديو مسموح للمشترك', itemType: 'video', fullPath: mediaA, isFeatured: true }
    });
    assert.strictEqual(itemARes.status, 201, `Create item A failed: ${itemARes.body}`);
    const itemAId = itemARes.json.item.id;

    const articleARes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/admin/items',
      headers: adminHdrs,
      body: { sectionId: secASubId, title: 'مقالة تقنية مسموحة', itemType: 'article', articleBody: 'محتوى مسموح للعرض.' }
    });
    assert.strictEqual(articleARes.status, 201, `Create article A failed: ${articleARes.body}`);
    const articleAId = articleARes.json.item.id;

    const itemBRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/admin/items',
      headers: adminHdrs,
      body: { sectionId: secBId, title: 'ملف سري خاص بالقسم ب', itemType: 'video', fullPath: mediaB, isFeatured: true }
    });
    assert.strictEqual(itemBRes.status, 201, `Create item B failed: ${itemBRes.body}`);
    const itemBId = itemBRes.json.item.id;

    const articleBRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/admin/items',
      headers: adminHdrs,
      body: { sectionId: secBId, title: 'مقالة مقيدة', itemType: 'article', articleBody: 'محتوى محظور.' }
    });
    assert.strictEqual(articleBRes.status, 201, `Create article B failed: ${articleBRes.body}`);
    const articleBId = articleBRes.json.item.id;

    // ----------------------------------------------------------------------
    // 3. Create Accounts from Admin Panel (Moderator + User Restricted to Sec A + Unrestricted User)
    //    with Profile Avatars
    // ----------------------------------------------------------------------
    const createMod = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/admin/users',
      headers: adminHdrs,
      body: {
        username: 'mod_kamel',
        displayName: 'مشرف المجلة',
        role: 'moderator',
        password: modPassword,
        avatarDataUrl: `data:image/png;base64,${TINY_PNG_BASE64}`
      }
    });
    assert.strictEqual(createMod.status, 201, `Create moderator failed: ${createMod.body}`);
    assert.ok(createMod.json.user.avatarUrl.startsWith('/uploads/avatars/'), 'Moderator avatar URL should be saved');
    createdAvatarFiles.push(path.basename(createMod.json.user.avatarUrl));

    // Verify avatar is served via local static route
    const avFetch = await httpRequest({ port, reqPath: createMod.json.user.avatarUrl });
    assert.strictEqual(avFetch.status, 200, 'Avatar static file should return 200');
    assert.ok(String(avFetch.headers['content-type'] || '').includes('image/png'), 'Avatar should have image/png mime');

    const createUserA = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/admin/users',
      headers: adminHdrs,
      body: {
        username: 'user_sec_a',
        displayName: 'مستخدم قسم التقنية',
        role: 'user',
        password: userAPassword,
        allowedSectionIds: [secAId]
      }
    });
    assert.strictEqual(createUserA.status, 201, `Create user_sec_a failed: ${createUserA.body}`);
    const userAId = createUserA.json.id;
    assert.deepStrictEqual(createUserA.json.user.allowedSectionIds, [secAId]);
    assert.strictEqual(createUserA.json.user.canAccessAdmin, false);

    const createUserAll = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/admin/users',
      headers: adminHdrs,
      body: {
        username: 'user_all',
        displayName: 'مستخدم عام',
        role: 'user',
        password: userAllPassword,
        allowedSectionIds: []
      }
    });
    assert.strictEqual(createUserAll.status, 201, `Create user_all failed: ${createUserAll.body}`);

    // ----------------------------------------------------------------------
    // 4. Test Moderator Role Permissions (Allowed Admin Content, Blocked Users/Settings/DB)
    // ----------------------------------------------------------------------
    const modLogin = await loginAdmin(port, 'mod_kamel', modPassword);
    assert.strictEqual(modLogin.status, 200, `Moderator admin login failed: ${modLogin.body}`);
    const modHdrs = {
      Cookie: extractCookiePair(modLogin.headers['set-cookie'], 'alkamel_admin_sid'),
      'X-Requested-With': 'XMLHttpRequest'
    };

    const modDash = await httpRequest({ port, reqPath: '/api/admin/dashboard', headers: modHdrs });
    assert.strictEqual(modDash.status, 200, 'Moderator must access dashboard');
    const modSecs = await httpRequest({ port, reqPath: '/api/admin/sections', headers: modHdrs });
    assert.strictEqual(modSecs.status, 200, 'Moderator must access sections');
    const modUsersBlocked = await httpRequest({ port, reqPath: '/api/admin/users', headers: modHdrs });
    assert.strictEqual(modUsersBlocked.status, 403, 'Moderator must be blocked from managing users');
    const modSettingsBlocked = await httpRequest({
      port,
      method: 'PUT',
      reqPath: '/api/admin/settings',
      headers: modHdrs,
      body: { site_name: 'اختبار' }
    });
    assert.strictEqual(modSettingsBlocked.status, 403, 'Moderator must be blocked from changing system settings');
    const modDbBlocked = await httpRequest({ port, reqPath: '/api/admin/database/backups', headers: modHdrs });
    assert.strictEqual(modDbBlocked.status, 403, 'Moderator must be blocked from DB backups');

    // ----------------------------------------------------------------------
    // 5. Test Regular User Blocked from Admin Panel (Login + API + Auth Status)
    // ----------------------------------------------------------------------
    const userAdminLoginBlocked = await loginAdmin(port, 'user_sec_a', userAPassword);
    assert.strictEqual(userAdminLoginBlocked.status, 403, 'Regular user must be denied admin login');
    assert.strictEqual(userAdminLoginBlocked.json.error, 'ADMIN_ACCESS_DENIED');

    // Regular user logs in via public magazine endpoint
    const userALogin1 = await loginMagazine(port, 'user_sec_a', userAPassword, 'Mobile-Phone-LAN/1.0');
    assert.strictEqual(userALogin1.status, 200, `User A magazine login failed: ${userALogin1.body}`);
    assertCookieSecureAttributes(userALogin1.headers['set-cookie'], 'alkamel_admin_sid');
    const userACookie1 = extractCookiePair(userALogin1.headers['set-cookie'], 'alkamel_admin_sid');
    let userAHdrs = { Cookie: userACookie1, 'X-Requested-With': 'XMLHttpRequest' };

    // Second device login for User A (to verify multi-session tracking & revocation)
    const userALogin2 = await loginMagazine(port, 'user_sec_a', userAPassword, 'Tablet-LAN/2.0');
    assert.strictEqual(userALogin2.status, 200);
    const userACookie2 = extractCookiePair(userALogin2.headers['set-cookie'], 'alkamel_admin_sid');
    const userADevice2Hdrs = { Cookie: userACookie2, 'X-Requested-With': 'XMLHttpRequest' };

    // Even with a valid magazine session, /api/admin/* must reject with 403 ADMIN_ACCESS_DENIED
    const userAdminDash = await httpRequest({ port, reqPath: '/api/admin/dashboard', headers: userAHdrs });
    assert.strictEqual(userAdminDash.status, 403, 'Regular user must get 403 on /api/admin/dashboard');
    assert.strictEqual(userAdminDash.json.error, 'ADMIN_ACCESS_DENIED');

    const userAdminStatus = await httpRequest({ port, reqPath: '/api/admin/auth/status', headers: userAHdrs });
    assert.strictEqual(userAdminStatus.status, 200);
    assert.strictEqual(userAdminStatus.json.authenticated, false);
    assert.strictEqual(userAdminStatus.json.adminDenied, true);

    // ----------------------------------------------------------------------
    // 6. Test Per-User Allowed Sections Enforcement Across All Public & Media Endpoints
    // ----------------------------------------------------------------------
    const userASections = await httpRequest({ port, reqPath: '/api/library/sections', headers: userAHdrs });
    assert.strictEqual(userASections.status, 200);
    const userASecIds = userASections.json.sections.map((s) => Number(s.id));
    assert.ok(userASecIds.includes(secAId), 'User A must see allowed Section A');
    assert.ok(!userASecIds.includes(secBId), 'User A must NOT see restricted Section B');

    const userABrowseRoot = await httpRequest({ port, reqPath: '/api/library/browse', headers: userAHdrs });
    assert.strictEqual(userABrowseRoot.status, 200);
    const rootSecIds = userABrowseRoot.json.items.map((x) => Number(x.sectionId || x.id));
    const rootPinnedIds = (userABrowseRoot.json.pinnedFeatured || []).map((x) => Number(x.id));
    assert.ok(rootSecIds.includes(secAId), 'Browse root must contain Section A');
    assert.ok(!rootSecIds.includes(secBId), 'Browse root must exclude Section B');
    assert.ok(rootPinnedIds.includes(itemAId), 'Pinned featured must include allowed item A');
    assert.ok(!rootPinnedIds.includes(itemBId), 'Pinned featured must exclude restricted item B');

    // Global search must also exclude restricted Section B items
    const userASearch = await httpRequest({
      port,
      reqPath: `/api/library/browse?q=${encodeURIComponent('سري')}`,
      headers: userAHdrs
    });
    assert.strictEqual(userASearch.status, 200);
    assert.strictEqual(userASearch.json.items.length, 0, 'Global search must never leak restricted Section B items');

    // Allowed subsection under Section A must inherit access
    const userABrowseSubA = await httpRequest({ port, reqPath: `/api/library/browse?sectionId=${secASubId}`, headers: userAHdrs });
    assert.strictEqual(userABrowseSubA.status, 200, 'Allowed subsection must be accessible');
    const userAArtA = await httpRequest({ port, reqPath: `/api/library/article/${articleAId}`, headers: userAHdrs });
    assert.strictEqual(userAArtA.status, 200, 'Article inside allowed subsection must be readable');

    // Direct access to restricted Section B (browse, item, article, stream, download) -> 403!
    const browseB = await httpRequest({ port, reqPath: `/api/library/browse?sectionId=${secBId}`, headers: userAHdrs });
    assert.strictEqual(browseB.status, 403, 'Direct browse of restricted Section B must return 403');
    assert.strictEqual(browseB.json.error, 'FORBIDDEN_SECTION');

    const itemBGet = await httpRequest({ port, reqPath: `/api/library/item/${itemBId}`, headers: userAHdrs });
    assert.strictEqual(itemBGet.status, 403, 'Direct item info in Section B must return 403');

    const articleBGet = await httpRequest({ port, reqPath: `/api/library/article/${articleBId}`, headers: userAHdrs });
    assert.strictEqual(articleBGet.status, 403, 'Direct article in Section B must return 403');

    const streamB = await httpRequest({ port, reqPath: `/stream/item/${itemBId}`, headers: userAHdrs });
    assert.strictEqual(streamB.status, 403, 'Direct stream of item in Section B must return 403');

    const downloadB = await httpRequest({ port, reqPath: `/download/item/${itemBId}`, headers: userAHdrs });
    assert.strictEqual(downloadB.status, 403, 'Direct download of item in Section B must return 403');

    // Allowed item A stream works with HTTP Range (206)
    const streamA = await httpRequest({
      port,
      reqPath: `/stream/item/${itemAId}`,
      headers: { ...userAHdrs, Range: 'bytes=0-127' }
    });
    assert.strictEqual(streamA.status, 206, 'Allowed item A stream should return 206 Partial Content');

    // Unrestricted user sees BOTH Section A and Section B
    const userAllLogin = await loginMagazine(port, 'user_all', userAllPassword);
    assert.strictEqual(userAllLogin.status, 200);
    const userAllHdrs = {
      Cookie: extractCookiePair(userAllLogin.headers['set-cookie'], 'alkamel_admin_sid'),
      'X-Requested-With': 'XMLHttpRequest'
    };
    const userAllBrowseB = await httpRequest({ port, reqPath: `/api/library/browse?sectionId=${secBId}`, headers: userAllHdrs });
    assert.strictEqual(userAllBrowseB.status, 200, 'Unrestricted user must be able to access Section B');

    // ----------------------------------------------------------------------
    // 7. Profile Update (Display Name + Avatar) & Saved User Preferences
    // ----------------------------------------------------------------------
    const profRes = await httpRequest({
      port,
      method: 'PUT',
      reqPath: '/api/auth/profile',
      headers: userAHdrs,
      body: {
        displayName: 'أحمد — مشترك التقنية',
        avatarDataUrl: `data:image/png;base64,${TINY_PNG_BASE64}`
      }
    });
    assert.strictEqual(profRes.status, 200, `Profile update failed: ${profRes.body}`);
    assert.strictEqual(profRes.json.user.displayName, 'أحمد — مشترك التقنية');
    assert.ok(profRes.json.user.avatarUrl.startsWith('/uploads/avatars/'));
    createdAvatarFiles.push(path.basename(profRes.json.user.avatarUrl));

    const prefsRes = await httpRequest({
      port,
      method: 'PUT',
      reqPath: '/api/auth/preferences',
      headers: userAHdrs,
      body: {
        theme: 'light',
        defaultSort: 'views',
        articleFontScale: 1.2,
        autoplayNext: false,
        subtitlesDefaultOn: true,
        defaultVolume: 0.65
      }
    });
    assert.strictEqual(prefsRes.status, 200, `Preferences save failed: ${prefsRes.body}`);
    assert.strictEqual(prefsRes.json.preferences.theme, 'light');
    assert.strictEqual(prefsRes.json.preferences.defaultSort, 'views');
    assert.strictEqual(prefsRes.json.preferences.autoplayNext, false);

    // ----------------------------------------------------------------------
    // 8. Secure Sessions Listing (No Raw Token Leak) + Self Password Change
    // ----------------------------------------------------------------------
    const mySessRes = await httpRequest({ port, reqPath: '/api/auth/sessions', headers: userAHdrs });
    assert.strictEqual(mySessRes.status, 200);
    assert.strictEqual(mySessRes.json.sessions.length, 2, 'User A should see 2 active device sessions');
    assert.ok(!mySessRes.body.includes(userACookie1.split('=')[1]), 'Raw session token must NEVER be exposed in sessions list');

    // Wrong current password rejected
    const badChangePass = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/auth/change-password',
      headers: userAHdrs,
      body: { currentPassword: 'wrong-password', newPassword: userANewPassword }
    });
    assert.strictEqual(badChangePass.status, 401, 'Wrong current password must be rejected with 401');

    // Valid password change rotates session and revokes Device 2 session immediately
    const goodChangePass = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/auth/change-password',
      headers: userAHdrs,
      body: { currentPassword: userAPassword, newPassword: userANewPassword }
    });
    assert.strictEqual(goodChangePass.status, 200, `Change password failed: ${goodChangePass.body}`);
    const rotatedCookie = extractCookiePair(goodChangePass.headers['set-cookie'], 'alkamel_admin_sid');
    assert.ok(rotatedCookie && rotatedCookie !== userACookie1, 'Password change must issue a fresh session token');
    userAHdrs = { Cookie: rotatedCookie, 'X-Requested-With': 'XMLHttpRequest' };

    // Device 2 old session must now be invalid (401 on protected endpoint)
    const dev2AfterPassChange = await httpRequest({ port, reqPath: '/api/auth/sessions', headers: userADevice2Hdrs });
    assert.strictEqual(dev2AfterPassChange.status, 401, 'Old sessions must be invalidated after password change');

    // Old password login must fail, new password must succeed
    const oldPassLogin = await loginMagazine(port, 'user_sec_a', userAPassword);
    assert.strictEqual(oldPassLogin.status, 401, 'Old password must fail login');
    const newPassLogin = await loginMagazine(port, 'user_sec_a', userANewPassword);
    assert.strictEqual(newPassLogin.status, 200, 'New password must succeed login');

    // ----------------------------------------------------------------------
    // 9. Logout & Session Revocation
    // ----------------------------------------------------------------------
    const newPassHdrs = {
      Cookie: extractCookiePair(newPassLogin.headers['set-cookie'], 'alkamel_admin_sid'),
      'X-Requested-With': 'XMLHttpRequest'
    };
    const logoutRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/auth/logout',
      headers: newPassHdrs
    });
    assert.strictEqual(logoutRes.status, 200);
    const afterLogoutCheck = await httpRequest({ port, reqPath: '/api/auth/sessions', headers: newPassHdrs });
    assert.strictEqual(afterLogoutCheck.status, 401, 'Session must be revoked immediately on logout');

    // ----------------------------------------------------------------------
    // 10. Disable Account -> Instant Session Revocation & Blocked Login + Last Admin Protection
    // ----------------------------------------------------------------------
    const disableRes = await httpRequest({
      port,
      method: 'PATCH',
      reqPath: `/api/admin/users/${userAId}/status`,
      headers: adminHdrs,
      body: { isActive: false }
    });
    assert.strictEqual(disableRes.status, 200, `Disable user failed: ${disableRes.body}`);

    // Active session of disabled user must immediately become unauthorized
    const disabledSessionCheck = await httpRequest({ port, reqPath: '/api/auth/sessions', headers: userAHdrs });
    assert.strictEqual(disabledSessionCheck.status, 401, 'Disabled user active session must be revoked immediately');

    // Disabled user login attempt must return 403 ACCOUNT_DISABLED
    const disabledLogin = await loginMagazine(port, 'user_sec_a', userANewPassword);
    assert.strictEqual(disabledLogin.status, 403, 'Disabled account login must return 403');
    assert.strictEqual(disabledLogin.json.error, 'ACCOUNT_DISABLED');

    // Attempting to disable last active admin must be blocked with 400
    const adminId = setupRes.json.user.id;
    const disableSelfAdmin = await httpRequest({
      port,
      method: 'PATCH',
      reqPath: `/api/admin/users/${adminId}/status`,
      headers: adminHdrs,
      body: { isActive: false }
    });
    assert.strictEqual(disableSelfAdmin.status, 400, 'Cannot disable active self / last admin');

    // Re-enable User A and confirm login works again
    const enableRes = await httpRequest({
      port,
      method: 'PATCH',
      reqPath: `/api/admin/users/${userAId}/status`,
      headers: adminHdrs,
      body: { isActive: true }
    });
    assert.strictEqual(enableRes.status, 200);
    const reEnabledLogin = await loginMagazine(port, 'user_sec_a', userANewPassword);
    assert.strictEqual(reEnabledLogin.status, 200, 'Re-enabled account should log in again');
    userAHdrs = {
      Cookie: extractCookiePair(reEnabledLogin.headers['set-cookie'], 'alkamel_admin_sid'),
      'X-Requested-With': 'XMLHttpRequest'
    };

    // ----------------------------------------------------------------------
    // 11. Login / Logout Audit Log Verification
    // ----------------------------------------------------------------------
    const authLogsRes = await httpRequest({ port, reqPath: '/api/admin/auth-logs?limit=200', headers: adminHdrs });
    assert.strictEqual(authLogsRes.status, 200);
    const eventTypes = new Set((authLogsRes.json.logs || []).map((l) => l.event_type));
    assert.ok(eventTypes.has('admin_setup'), 'Auth logs must record admin_setup');
    assert.ok(eventTypes.has('login_success'), 'Auth logs must record login_success');
    assert.ok(eventTypes.has('login_failed'), 'Auth logs must record login_failed');
    assert.ok(eventTypes.has('login_blocked_admin'), 'Auth logs must record login_blocked_admin');
    assert.ok(eventTypes.has('login_blocked_disabled'), 'Auth logs must record login_blocked_disabled');
    assert.ok(eventTypes.has('password_changed'), 'Auth logs must record password_changed');
    assert.ok(eventTypes.has('account_disabled'), 'Auth logs must record account_disabled');
    assert.ok(eventTypes.has('account_enabled'), 'Auth logs must record account_enabled');
    assert.ok(eventTypes.has('logout'), 'Auth logs must record logout');

    const myLogsRes = await httpRequest({ port, reqPath: '/api/auth/my-logs', headers: userAHdrs });
    assert.strictEqual(myLogsRes.status, 200);
    assert.ok(myLogsRes.json.logs.length >= 4, 'User should be able to view own auth history');

    // ----------------------------------------------------------------------
    // 12. Server Restart Persistence (Accounts, Preferences, Allowed Sections, Sessions, Logs)
    // ----------------------------------------------------------------------
    await instance.close();
    instance = await startServer(startOptions());
    port = instance.port;

    const meAfterRestart = await httpRequest({ port, reqPath: '/api/auth/me', headers: userAHdrs });
    assert.strictEqual(meAfterRestart.status, 200);
    assert.strictEqual(meAfterRestart.json.authenticated, true, 'User session must survive server restart');
    assert.strictEqual(meAfterRestart.json.user.displayName, 'أحمد — مشترك التقنية');
    assert.strictEqual(meAfterRestart.json.user.preferences.theme, 'light');
    assert.strictEqual(meAfterRestart.json.user.preferences.defaultSort, 'views');
    assert.deepStrictEqual(meAfterRestart.json.user.allowedSectionIds, [secAId]);

    const stillBlockedB = await httpRequest({ port, reqPath: `/api/library/browse?sectionId=${secBId}`, headers: userAHdrs });
    assert.strictEqual(stillBlockedB.status, 403, 'Section access restriction must persist across restart');

    console.log('✅ Phase 8 Users, Roles, Section Access, Avatars, Sessions, Preferences & Audit Logs test PASSED!');
  } finally {
    if (instance) {
      try { await instance.close(); } catch (_e) {}
    }
    for (const file of createdAvatarFiles) {
      try {
        const full = path.join(avatarsDir, file);
        if (fs.existsSync(full)) fs.unlinkSync(full);
      } catch (_e) {}
    }
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_e) {}
  }
}

runPhase8Tests().catch((err) => {
  console.error('❌ Phase 8 test FAILED:', err);
  process.exit(1);
});
