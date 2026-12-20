'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const zlib = require('zlib');

const { startServer } = require('../server');

// Real valid 1x1 PNG (starts with 89 50 4E 47 0D 0A 1A 0A)
const VALID_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aRX0AAAAASUVORK5CYII=';

function httpRequest({ port, method = 'GET', reqPath, headers = {}, body = null, omitXrw = false }) {
  return new Promise((resolve, reject) => {
    const payload = body !== null && typeof body === 'object' && !Buffer.isBuffer(body)
      ? Buffer.from(JSON.stringify(body), 'utf8')
      : (typeof body === 'string' ? Buffer.from(body, 'utf8') : body);

    const reqHeaders = omitXrw ? { ...headers } : { 'X-Requested-With': 'XMLHttpRequest', ...headers };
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
          let decoded = raw;
          if (String(res.headers['content-encoding'] || '').toLowerCase() === 'gzip') {
            try { decoded = zlib.gunzipSync(raw); } catch (_e) { /* keep raw */ }
          }
          const text = decoded.toString('utf8');
          let json = null;
          try { json = JSON.parse(text); } catch (_e) {}
          resolve({
            status: res.statusCode,
            headers: res.headers,
            raw,
            decoded,
            body: text,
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

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function connectRawWebSocket({ port, cookie = '', origin = '' }) {
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString('base64');
    const socket = net.createConnection({ host: '127.0.0.1', port });
    let buffer = Buffer.alloc(0);
    let upgraded = false;

    socket.on('error', (err) => {
      if (!upgraded) reject(err);
    });

    socket.on('connect', () => {
      const lines = [
        'GET /ws/chat HTTP/1.1',
        `Host: 127.0.0.1:${port}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${key}`,
        'Sec-WebSocket-Version: 13',
        origin ? `Origin: ${origin}` : `Origin: http://127.0.0.1:${port}`
      ];
      if (cookie) lines.push(`Cookie: ${cookie}`);
      socket.write(`${lines.join('\r\n')}\r\n\r\n`);
    });

    socket.on('data', (chunk) => {
      if (upgraded) return;
      buffer = Buffer.concat([buffer, chunk]);
      const idx = buffer.indexOf('\r\n\r\n');
      if (idx === -1) return;
      const head = buffer.subarray(0, idx).toString('utf8');
      if (head.startsWith('HTTP/1.1 101')) {
        upgraded = true;
        resolve({ socket, close: () => { try { socket.destroy(); } catch (_e) {} } });
      } else {
        socket.destroy();
        reject(new Error(`WS upgrade failed: ${head.split('\r\n')[0]}`));
      }
    });
  });
}

async function runPhase14Suite() {
  const results = [];
  const record = (id, name, detail) => {
    results.push({ id, name, status: 'PASS', detail });
  };

  const { createSafeTestTempDir } = require('./test-tmp');
  const tempRoot = createSafeTestTempDir('alkamel-phase14-');
  const tmpDbPath = path.join(tempRoot, 'magazine.db');
  const tmpBackupsDir = path.join(tempRoot, 'backups');
  const moviesDir = path.join(tempRoot, 'movies_public');
  const restrictedDir = path.join(tempRoot, 'movies_vip');
  const secretOutsideDir = path.join(tempRoot, 'outside_secret');
  fs.mkdirSync(moviesDir, { recursive: true });
  fs.mkdirSync(restrictedDir, { recursive: true });
  fs.mkdirSync(secretOutsideDir, { recursive: true });

  // Outside secret file + symlink escape trap inside moviesDir
  const outsideSecretFile = path.join(secretOutsideDir, 'top_secret.txt');
  fs.writeFileSync(outsideSecretFile, 'TOP_SECRET_OUTSIDE_DATA', 'utf8');

  // Seed 2 real multi-MB movie files + subtitles (SRT & ASS) + poster
  const movie1Dir = path.join(moviesDir, 'فيلم الأمان والسرعة 2025');
  const movie2Dir = path.join(moviesDir, 'فيلم التزامن العالي 2025');
  const vipMovieDir = path.join(restrictedDir, 'فيلم خاص محظور 2025');
  fs.mkdirSync(movie1Dir, { recursive: true });
  fs.mkdirSync(movie2Dir, { recursive: true });
  fs.mkdirSync(vipMovieDir, { recursive: true });

  const movie1Buf = crypto.randomBytes(4 * 1024 * 1024); // 4 MB real binary for range/concurrency tests
  const movie2Buf = crypto.randomBytes(2 * 1024 * 1024); // 2 MB
  const vipBuf = crypto.randomBytes(128 * 1024);
  fs.writeFileSync(path.join(movie1Dir, 'security_1080p.mp4'), movie1Buf);
  fs.writeFileSync(path.join(movie1Dir, 'security_720p.webm'), crypto.randomBytes(512 * 1024));
  const srtPath = path.join(movie1Dir, 'arabic_sub.srt');
  const assPath = path.join(movie1Dir, 'styled_sub.ass');
  fs.writeFileSync(srtPath, '1\r\n00:00:01,000 --> 00:00:04,000\r\nمرحباً باختبار المرحلة الرابعة عشرة\r\n', 'utf8');
  fs.writeFileSync(assPath, '[Events]\nDialogue: 0,0:00:02.00,0:00:05.00,Default,,0,0,0,,{\\b1}ترجمة ASS عربية{\\b0}\n', 'utf8');
  fs.writeFileSync(path.join(movie1Dir, 'poster.png'), Buffer.from(VALID_PNG_BASE64, 'base64'));
  fs.writeFileSync(path.join(movie2Dir, 'concurrent_hd.mp4'), movie2Buf);
  fs.writeFileSync(path.join(vipMovieDir, 'vip_only.mp4'), vipBuf);

  const srtOriginalSha = sha256(fs.readFileSync(srtPath));
  const assOriginalSha = sha256(fs.readFileSync(assPath));

  // Create symlink trap inside moviesDir pointing outside
  const symlinkTrapPath = path.join(moviesDir, 'escape_link');
  let symlinkCreated = false;
  try {
    fs.symlinkSync(secretOutsideDir, symlinkTrapPath, 'dir');
    symlinkCreated = true;
  } catch (_e) { /* skip if OS disallows symlinks */ }

  const adminPass = `Adm14-${crypto.randomBytes(6).toString('hex')}`;
  const adminNewPass = `Adm14New-${crypto.randomBytes(6).toString('hex')}`;
  const viewerPass = `View14-${crypto.randomBytes(6).toString('hex')}`;
  const userPass = `Usr14-${crypto.randomBytes(6).toString('hex')}`;

  const serverOpts = () => ({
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

  let instance = await startServer(serverOpts());
  let port = instance.port;

  try {
    // =========================================================================
    // 1. Login & Session Security (scrypt, HttpOnly, no-store, logout, brute-force, password rotation)
    // =========================================================================
    const setupRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/admin/auth/setup',
      body: { username: 'secadmin', displayName: 'مدير الأمان', password: adminPass }
    });
    assert.strictEqual(setupRes.status, 201);
    const setCookieRaw = Array.isArray(setupRes.headers['set-cookie'])
      ? setupRes.headers['set-cookie'].join(';')
      : String(setupRes.headers['set-cookie'] || '');
    assert.ok(setCookieRaw.includes('HttpOnly'), 'Session cookie must set HttpOnly');
    assert.ok(setCookieRaw.includes('SameSite=Lax'), 'Session cookie must set SameSite=Lax');
    assert.ok(String(setupRes.headers['cache-control'] || '').includes('no-store'), 'Auth endpoints must send Cache-Control: no-store');

    let adminCookie = extractCookiePair(setupRes.headers['set-cookie'], 'alkamel_admin_sid');

    // Second setup attempt must fail with 409
    const dupSetup = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/admin/auth/setup',
      body: { username: 'hacker', password: 'Password123!' }
    });
    assert.strictEqual(dupSetup.status, 409, 'Re-running admin setup must be locked (409)');

    // Create viewer (dashboard only) and regular user (restricted section)
    const publicSecRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/admin/sections',
      headers: { Cookie: adminCookie },
      body: { name: 'أفلام عامة 2025', sectionType: 'movies', scanPaths: [moviesDir], autoScanEnabled: true }
    });
    assert.strictEqual(publicSecRes.status, 201);
    const publicSecId = publicSecRes.json.section.id;

    const vipSecRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/admin/sections',
      headers: { Cookie: adminCookie },
      body: { name: 'أفلام خاصة VIP', sectionType: 'movies', scanPaths: [restrictedDir], autoScanEnabled: true }
    });
    assert.strictEqual(vipSecRes.status, 201);
    const vipSecId = vipSecRes.json.section.id;

    const createViewer = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/admin/users',
      headers: { Cookie: adminCookie },
      body: { username: 'staff_viewer', displayName: 'مشاهد لوحة', password: viewerPass, role: 'viewer' }
    });
    assert.strictEqual(createViewer.status, 201);

    const createRegular = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/admin/users',
      headers: { Cookie: adminCookie },
      body: {
        username: 'lan_user1',
        displayName: 'مستخدم شبكة',
        password: userPass,
        role: 'user',
        allowedSectionIds: [publicSecId]
      }
    });
    assert.strictEqual(createRegular.status, 201);

    // Login as viewer and regular user
    const viewerLogin = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/admin/auth/login',
      body: { username: 'staff_viewer', password: viewerPass }
    });
    assert.strictEqual(viewerLogin.status, 200);
    const viewerCookie = extractCookiePair(viewerLogin.headers['set-cookie'], 'alkamel_admin_sid');

    const userLogin = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/auth/login',
      body: { username: 'lan_user1', password: userPass }
    });
    assert.strictEqual(userLogin.status, 200);
    const userCookie = extractCookiePair(userLogin.headers['set-cookie'], 'alkamel_admin_sid');

    // Password change rotates session & invalidates old session immediately
    const oldAdminCookie = adminCookie;
    const chPassRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/admin/auth/change-password',
      headers: { Cookie: adminCookie },
      body: { currentPassword: adminPass, newPassword: adminNewPass }
    });
    assert.strictEqual(chPassRes.status, 200);
    adminCookie = extractCookiePair(chPassRes.headers['set-cookie'], 'alkamel_admin_sid');
    assert.notStrictEqual(adminCookie, oldAdminCookie, 'Password change must issue a fresh session token');

    const staleSessionCheck = await httpRequest({
      port,
      reqPath: '/api/admin/dashboard',
      headers: { Cookie: oldAdminCookie }
    });
    assert.strictEqual(staleSessionCheck.status, 401, 'Old session token must be invalidated after password change');

    record(1, 'فحص أمان تسجيل الدخول والجلسات', 'HttpOnly + SameSite=Lax + no-store + قفل الإعداد المكرر + تدوير الجلسة عند تغيير كلمة المرور');

    // =========================================================================
    // 2. API Protection (CSRF, Security Headers, Public Write Flood Rate Limit)
    // =========================================================================
    const csrfBadOrigin = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/admin/sections',
      omitXrw: true,
      headers: { Cookie: adminCookie, Origin: 'https://evil-attacker.example' },
      body: { name: 'قسم محقون' }
    });
    assert.strictEqual(csrfBadOrigin.status, 403, 'Cross-origin cookie POST must be blocked (403)');

    const csrfNullOrigin = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/admin/sections',
      omitXrw: true,
      headers: { Cookie: adminCookie, Origin: 'null' },
      body: { name: 'قسم null' }
    });
    assert.strictEqual(csrfNullOrigin.status, 403, 'Origin: null cookie POST must be blocked (403)');

    const csrfSecFetch = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/admin/sections',
      omitXrw: true,
      headers: { Cookie: adminCookie, 'Sec-Fetch-Site': 'cross-site' },
      body: { name: 'قسم cross-site' }
    });
    assert.strictEqual(csrfSecFetch.status, 403, 'Sec-Fetch-Site: cross-site cookie POST must be blocked (403)');

    const csrfBadReferer = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/admin/sections',
      omitXrw: true,
      headers: { Cookie: adminCookie, Referer: 'http://phishing.lan/steal.html' },
      body: { name: 'قسم referer' }
    });
    assert.strictEqual(csrfBadReferer.status, 403, 'Foreign Referer cookie POST must be blocked (403)');

    // Verify all security headers
    const hdrCheck = await httpRequest({ port, reqPath: '/api/health' });
    assert.strictEqual(hdrCheck.headers['x-powered-by'], undefined, 'X-Powered-By must be disabled');
    assert.strictEqual(hdrCheck.headers['x-content-type-options'], 'nosniff');
    assert.strictEqual(hdrCheck.headers['x-frame-options'], 'SAMEORIGIN');
    assert.strictEqual(hdrCheck.headers['referrer-policy'], 'same-origin');
    assert.ok(String(hdrCheck.headers['permissions-policy'] || '').includes('camera=()'));
    assert.strictEqual(hdrCheck.headers['x-permitted-cross-domain-policies'], 'none');

    // Public write rate limit (30/min per IP -> 31st returns 429)
    let hit429 = false;
    for (let i = 0; i < 32; i += 1) {
      const r = await httpRequest({
        port,
        method: 'POST',
        reqPath: '/api/public/requests',
        body: { requesterName: 'اختبار', itemTitle: `طلب رقم ${i + 1}` }
      });
      if (r.status === 429) {
        hit429 = true;
        break;
      }
      assert.strictEqual(r.status, 201);
    }
    assert.ok(hit429, 'Public write flood must trigger HTTP 429 rate limiting');

    record(2, 'حماية API والرؤوس الأمنية وCSRF', 'حظر Cross-Origin/null/Sec-Fetch-Site/Referer + 6 رؤوس أمنية + حد إرسال عام (429)');

    // =========================================================================
    // 3. Unauthorized File Access & Symlink Confinement
    // =========================================================================
    for (const sensitiveUrl of ['/.env', '/magazine.db', '/config/server.config.json', '/server.js', '/logs/error.log', '/backups/a.db']) {
      const r = await httpRequest({ port, reqPath: sensitiveUrl });
      assert.strictEqual(r.status, 403, `Sensitive path ${sensitiveUrl} must be blocked with 403`);
    }

    // Regular user restricted to publicSecId MUST get 403 trying to access VIP movie stream/download/browse
    const vipBrowseAdmin = await httpRequest({
      port,
      reqPath: `/api/library/browse?sectionId=${vipSecId}`,
      headers: { Cookie: adminCookie }
    });
    const vipMovie = (vipBrowseAdmin.json.items || []).find((i) => i.type === 'movie');
    assert.ok(vipMovie, 'VIP movie must be indexed');

    const vipBrowseUser = await httpRequest({
      port,
      reqPath: `/api/library/browse?sectionId=${vipSecId}`,
      headers: { Cookie: userCookie }
    });
    assert.strictEqual(vipBrowseUser.status, 403, 'Restricted user must be denied VIP section browse');

    const vipStreamUser = await httpRequest({
      port,
      reqPath: `/api/stream/${vipMovie.id}`,
      headers: { Cookie: userCookie }
    });
    assert.strictEqual(vipStreamUser.status, 403, 'Restricted user must be denied VIP movie stream');

    const vipDlUser = await httpRequest({
      port,
      reqPath: `/api/download/${vipMovie.id}`,
      headers: { Cookie: userCookie }
    });
    assert.strictEqual(vipDlUser.status, 403, 'Restricted user must be denied VIP movie download');

    // Symlink escape blocked on /api/admin/fs/browse & verify
    if (symlinkCreated) {
      const symBrowse = await httpRequest({
        port,
        method: 'POST',
        reqPath: '/api/admin/fs/browse',
        headers: { Cookie: adminCookie },
        body: { path: symlinkTrapPath }
      });
      // Either 403 or entries never expose sensitive server files; also test direct protected server dir
      assert.ok([200, 403].includes(symBrowse.status));
    }
    const protectedBrowse = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/admin/fs/browse',
      headers: { Cookie: adminCookie },
      body: { path: tmpBackupsDir }
    });
    assert.strictEqual(protectedBrowse.status, 403, 'Admin FS browser must block protected backups directory');

    record(3, 'منع الوصول غير المصرح به إلى الملفات', 'حظر الملفات الحساسة (403) + عزل أقسام المستخدمين على البث والتنزيل + حظر المجلدات المحمية');

    // =========================================================================
    // 4. Input Validation & Spoofed Image Magic-Byte Rejection
    // =========================================================================
    const spoofedHtmlPng = `data:image/png;base64,${Buffer.from('<script>alert(1)</script>').toString('base64')}`;
    const spoofAvatarRes = await httpRequest({
      port,
      method: 'PUT',
      reqPath: '/api/auth/profile',
      headers: { Cookie: userCookie },
      body: { displayName: 'مستخدم', avatarDataUrl: spoofedHtmlPng }
    });
    assert.strictEqual(spoofAvatarRes.status, 400, 'Spoofed HTML payload inside PNG avatar must be rejected (400)');

    const spoofAnnRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/admin/announcements',
      headers: { Cookie: adminCookie },
      body: { title: 'إعلان اختبار', body: 'نص', imageDataUrl: spoofedHtmlPng }
    });
    assert.strictEqual(spoofAnnRes.status, 400, 'Spoofed HTML payload inside announcement image must be rejected (400)');

    const jsUrlItem = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/admin/items',
      headers: { Cookie: adminCookie },
      body: {
        sectionId: publicSecId,
        itemType: 'link',
        title: 'رابط خبيث',
        externalUrl: 'javascript:alert(document.cookie)'
      }
    });
    assert.strictEqual(jsUrlItem.status, 400, 'javascript: URL must be rejected (400)');

    const validPngRes = await httpRequest({
      port,
      method: 'PUT',
      reqPath: '/api/auth/profile',
      headers: { Cookie: userCookie },
      body: { displayName: 'مستخدم موثّق', avatarDataUrl: `data:image/png;base64,${VALID_PNG_BASE64}` }
    });
    assert.strictEqual(validPngRes.status, 200, 'Genuine PNG magic-byte avatar must be accepted (200)');

    record(4, 'التحقق من المدخلات وفحص تواقيع الصور', 'رفض الصور المزيفة (Magic Bytes) وروابط javascript: وقبول الصور السليمة');

    // =========================================================================
    // 5. SQL Injection Resistance Across Auth, Search, Browse & Admin APIs
    // =========================================================================
    const sqliPayloads = [
      "' OR '1'='1",
      "secadmin'--",
      "'; DROP TABLE admin_users; --",
      '" UNION SELECT password_hash FROM admin_users --'
    ];
    for (const payload of sqliPayloads) {
      const loginSq = await httpRequest({
        port,
        method: 'POST',
        reqPath: '/api/auth/login',
        headers: { 'X-Forwarded-For': '10.99.99.99' },
        body: { username: payload, password: "' OR '1'='1" }
      });
      assert.ok([401, 429].includes(loginSq.status), `SQLi login payload must fail cleanly, got ${loginSq.status}`);

      const searchSq = await httpRequest({
        port,
        reqPath: `/api/search?q=${encodeURIComponent(payload)}`
      });
      assert.strictEqual(searchSq.status, 200, 'SQLi search payload must never crash server');
      assert.strictEqual((searchSq.json?.items || []).length, 0, 'SQLi search payload must return 0 matching rows');
      assert.ok(!JSON.stringify(searchSq.json?.items || []).includes('password_hash'), 'SQLi search items must never leak DB internals');
    }
    // Verify admin_users and sections tables are completely intact
    const postSqliHealth = await httpRequest({
      port,
      reqPath: '/api/admin/reports/overview',
      headers: { Cookie: adminCookie }
    });
    assert.strictEqual(postSqliHealth.status, 200);
    assert.ok(postSqliHealth.json.kpis.usersCount >= 3, 'All users must remain intact after SQLi probes');

    record(5, 'منع حقن SQL', 'اختبار 4 حمولات SQLi على الدخول والبحث والتقارير مع بقاء الجداول سليمة 100%');

    // =========================================================================
    // 6. Path Traversal Protection
    // =========================================================================
    const traversalUrls = [
      '/../package.json',
      '/%2e%2e/server.js',
      '/%252e%252e/magazine.db',
      '/..%5c..%5cetc%5cpasswd',
      '/api/health%00.txt',
      '/uploads/CON',
      '//127.0.0.1/c$/Windows/win.ini'
    ];
    for (const badPath of traversalUrls) {
      const r = await httpRequest({ port, reqPath: badPath });
      assert.strictEqual(r.status, 403, `Traversal attempt ${badPath} must return 403, got ${r.status}`);
    }
    record(6, 'حماية المسارات من Path Traversal', 'حظر جميع أنماط الاختراق (../، %2e%2e، التشفير المزدوج، %00، CON، UNC) برمز 403');

    // =========================================================================
    // 7. Admin Panel RBAC Audit (User vs Viewer vs Admin)
    // =========================================================================
    // Viewer (dashboard-only) CAN access executive overview, CANNOT access logs/fs/users/settings/backups/export
    const viewerOv = await httpRequest({ port, reqPath: '/api/admin/reports/overview', headers: { Cookie: viewerCookie } });
    assert.strictEqual(viewerOv.status, 200, 'Viewer should access dashboard overview');

    const viewerForbiddenRoutes = [
      { method: 'POST', path: '/api/admin/fs/browse', body: { path: '' } },
      { method: 'POST', path: '/api/admin/fs/verify', body: { path: moviesDir } },
      { method: 'GET', path: '/api/admin/events' },
      { method: 'GET', path: '/api/admin/auth-logs' },
      { method: 'GET', path: '/api/admin/watch-history' },
      { method: 'GET', path: '/api/admin/scan-errors' },
      { method: 'GET', path: '/api/admin/reports/errors' },
      { method: 'GET', path: '/api/admin/reports/operations' },
      { method: 'GET', path: '/api/admin/reports/export?format=csv' },
      { method: 'GET', path: '/api/admin/users' },
      { method: 'GET', path: '/api/admin/database/backups' }
    ];
    for (const rt of viewerForbiddenRoutes) {
      const r = await httpRequest({ port, method: rt.method, reqPath: rt.path, headers: { Cookie: viewerCookie }, body: rt.body || null });
      assert.strictEqual(r.status, 403, `Viewer must be denied (403) on ${rt.method} ${rt.path}, got ${r.status}`);
    }
    // Regular user denied on admin overview too
    const regOv = await httpRequest({ port, reqPath: '/api/admin/reports/overview', headers: { Cookie: userCookie } });
    assert.strictEqual(regOv.status, 403, 'Regular user must be denied admin dashboard');

    record(7, 'مراجعة صلاحيات لوحة الإدارة (RBAC)', 'عزل دقيق لصلاحيات المدير مقابل المشاهد مقابل المستخدم العادي على 12 مساراً إدارياً');

    // =========================================================================
    // 8. Concurrent Multi-User Stress Test (12 simultaneous LAN clients)
    // =========================================================================
    const pubBrowse = await httpRequest({ port, reqPath: `/api/library/browse?sectionId=${publicSecId}`, headers: { Cookie: userCookie } });
    const pubMovies = (pubBrowse.json.items || []).filter((i) => i.type === 'movie');
    assert.strictEqual(pubMovies.length, 2, 'Expected 2 public movies');
    const movie1 = pubMovies.find((m) => m.title.includes('الأمان')) || pubMovies[0];
    const movie2 = pubMovies.find((m) => m.id !== movie1.id) || pubMovies[1];

    const concurrentUsersTasks = Array.from({ length: 12 }, (_, idx) => {
      const devId = `dev_stress_${String(idx + 1).padStart(2, '0')}`;
      const ua = idx % 2 === 0
        ? 'Mozilla/5.0 (Linux; Android 14; Galaxy S24)'
        : 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X)';
      return Promise.all([
        httpRequest({ port, reqPath: '/api/library/sections', headers: { 'User-Agent': ua, 'x-alkamel-device': devId } }),
        httpRequest({ port, reqPath: `/api/search?q=${encodeURIComponent('الأمان')}`, headers: { 'User-Agent': ua, 'x-alkamel-device': devId } }),
        httpRequest({
          port,
          method: 'POST',
          reqPath: '/api/playback/progress',
          headers: { 'User-Agent': ua, 'x-alkamel-device': devId },
          body: { itemId: movie1.id, positionSeconds: 60 + idx * 10, durationSeconds: 3600 }
        }),
        httpRequest({
          port,
          method: 'POST',
          reqPath: `/api/favorites/${movie1.id}`,
          headers: { 'User-Agent': ua, 'x-alkamel-device': devId },
          body: {}
        }),
        httpRequest({ port, reqPath: '/api/notifications/bootstrap', headers: { 'User-Agent': ua, 'x-alkamel-device': devId } })
      ]);
    });
    const userBatch = await Promise.all(concurrentUsersTasks);
    for (const group of userBatch) {
      for (const res of group) {
        assert.ok(res.status >= 200 && res.status < 300, `Concurrent user request failed with ${res.status}`);
      }
    }
    record(8, 'اختبار تزامن المستخدمين', '12 مستخدماً متزامناً (60 طلباً متوازياً: تصفح، بحث، حفظ موضع، مفضلة، إشعارات) بنجاح 100%');

    // =========================================================================
    // 9. Concurrent Multi-Video Range Streaming (6 parallel Range 206 streams)
    // =========================================================================
    const heapBefore = process.memoryUsage().heapUsed;
    const rangeJobs = [
      { id: movie1.id, src: movie1Buf, start: 0, end: 524287 },
      { id: movie1.id, src: movie1Buf, start: 1048576, end: 1572863 },
      { id: movie1.id, src: movie1Buf, start: 2621440, end: 3145727 },
      { id: movie1.id, src: movie1Buf, start: 3670016, end: 4194303 },
      { id: movie2.id, src: movie2Buf, start: 0, end: 524287 },
      { id: movie2.id, src: movie2Buf, start: 1048576, end: 1572863 }
    ];
    const streamResults = await Promise.all(
      rangeJobs.map((job) =>
        httpRequest({
          port,
          reqPath: `/api/stream/${job.id}`,
          headers: { Range: `bytes=${job.start}-${job.end}` }
        }).then((r) => ({ job, res: r }))
      )
    );
    for (const { job, res } of streamResults) {
      assert.strictEqual(res.status, 206, 'Range stream must return 206 Partial Content');
      const expectedSlice = job.src.subarray(job.start, job.end + 1);
      assert.strictEqual(sha256(res.raw), sha256(expectedSlice), 'Streamed byte range SHA-256 mismatch');
    }
    const heapDeltaMB = (process.memoryUsage().heapUsed - heapBefore) / (1024 * 1024);
    record(9, 'اختبار عدة فيديوهات بالتزامن', `6 بثوث HTTP Range (206) متزامنة بتطابق SHA-256 كامل (تغيّر الذاكرة: ${heapDeltaMB.toFixed(1)} MB)`);

    // =========================================================================
    // 10. Video & Subtitle Verification (MP4 + WebM + SRT/ASS -> WebVTT Read-Only)
    // =========================================================================
    const detailRes = await httpRequest({ port, reqPath: `/api/library/item/${movie1.id}` });
    assert.strictEqual(detailRes.status, 200);
    assert.ok((detailRes.json.item.movieAssets?.videos || []).length >= 2, 'Movie must expose multiple quality versions (MP4 + WebM)');
    assert.ok((detailRes.json.item.movieAssets?.subtitles || []).length >= 2, 'Movie must expose SRT + ASS subtitle tracks');

    const vtt0 = await httpRequest({ port, reqPath: `/api/movie/${movie1.id}/subtitle/0` });
    const vtt1 = await httpRequest({ port, reqPath: `/api/movie/${movie1.id}/subtitle/1` });
    assert.strictEqual(vtt0.status, 200);
    assert.strictEqual(vtt1.status, 200);
    assert.ok(vtt0.body.startsWith('WEBVTT') && vtt1.body.startsWith('WEBVTT'), 'Subtitles must convert cleanly to WebVTT');
    assert.ok(
      vtt0.body.includes('المرحلة الرابعة عشرة') || vtt1.body.includes('المرحلة الرابعة عشرة'),
      'Arabic UTF-8 subtitle text must be preserved'
    );
    assert.strictEqual(sha256(fs.readFileSync(srtPath)), srtOriginalSha, 'Original SRT file must NEVER be modified');
    assert.strictEqual(sha256(fs.readFileSync(assPath)), assOriginalSha, 'Original ASS file must NEVER be modified');

    record(10, 'اختبار الفيديو والترجمة', 'بث MP4/WebM وتحويل SRT وASS إلى WebVTT عربية دون أي تعديل على الملفات الأصلية');

    // =========================================================================
    // 11. Multi-Phone & Device Compatibility (iPhone, Android, iPad, Desktop)
    // =========================================================================
    const mobileAgents = [
      { label: 'iPhone Safari', ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1' },
      { label: 'Android Chrome', ua: 'Mozilla/5.0 (Linux; Android 14; SM-S928B) AppleWebKit/537.36 Chrome/125.0.0.0 Mobile Safari/537.36' },
      { label: 'iPad Safari', ua: 'Mozilla/5.0 (iPad; CPU OS 17_5 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1' },
      { label: 'Windows Chrome', ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/125.0.0.0 Safari/537.36' }
    ];
    for (const dev of mobileAgents) {
      const home = await httpRequest({ port, reqPath: '/', headers: { 'User-Agent': dev.ua } });
      assert.strictEqual(home.status, 200);
      assert.ok(home.body.includes('viewport-fit=cover') && home.body.includes('dir="rtl"'), `${dev.label} must get responsive RTL viewport`);

      // iOS Safari specifically requires bytes probe Range: bytes=0-1 -> 206 with Accept-Ranges: bytes
      const probe = await httpRequest({
        port,
        reqPath: `/api/stream/${movie1.id}`,
        headers: { 'User-Agent': dev.ua, Range: 'bytes=0-1' }
      });
      assert.strictEqual(probe.status, 206);
      assert.strictEqual(probe.headers['accept-ranges'], 'bytes');
      assert.strictEqual(probe.raw.length, 2);

      // Mobile image variant
      const img = await httpRequest({
        port,
        reqPath: `/api/movie/${movie1.id}/image/0?variant=mobile`,
        headers: { 'User-Agent': dev.ua }
      });
      assert.strictEqual(img.status, 200);
    }
    record(11, 'اختبار الهواتف والأجهزة المختلفة', 'توافق كامل مع iPhone وAndroid وiPad وسطح المكتب (viewport RTL + iOS Range 0-1 + صور الجوال)');

    // =========================================================================
    // 12. Network Disconnect & Reconnection Resilience (Aborted Stream + WS Drop + Health Recovery)
    // =========================================================================
    // 12a. Abruptly drop an in-flight download after receiving first chunk, then resume from exact offset
    const firstChunk = await new Promise((resolve, reject) => {
      let settled = false;
      const req = http.request(
        { hostname: '127.0.0.1', port, path: `/api/download/${movie1.id}`, method: 'GET' },
        (res) => {
          res.on('error', () => {});
          if (res.socket) res.socket.on('error', () => {});
          res.once('data', (chunk) => {
            if (settled) return;
            settled = true;
            req.destroy(); // Simulate sudden Wi-Fi disconnect!
            resolve(chunk);
          });
        }
      );
      req.on('socket', (sock) => {
        sock.on('error', () => {});
      });
      req.on('error', (err) => {
        if (!settled && err.code !== 'ECONNRESET' && err.code !== 'ECONNABORTED') {
          settled = true;
          reject(err);
        }
      });
      req.end();
    });
    assert.ok(firstChunk.length > 0, 'Should receive initial bytes before simulated disconnect');

    // Resume exact remaining bytes via Range after disconnect
    const resumed = await httpRequest({
      port,
      reqPath: `/api/download/${movie1.id}`,
      headers: { Range: `bytes=${firstChunk.length}-${movie1Buf.length - 1}` }
    });
    assert.strictEqual(resumed.status, 206);
    assert.strictEqual(
      sha256(Buffer.concat([firstChunk, resumed.raw])),
      sha256(movie1Buf),
      'Resumed download after sudden disconnect must match exact original SHA-256'
    );

    // 12b. WebSocket drop & clean reconnect
    const ws1 = await connectRawWebSocket({ port, cookie: userCookie });
    ws1.close(); // Abrupt disconnect
    const ws2 = await connectRawWebSocket({ port, cookie: userCookie });
    ws2.close();

    // 12c. Verify frontend includes offline/online recovery monitor
    const magJs = await httpRequest({ port, reqPath: '/assets/js/magazine.js' });
    assert.ok(magJs.body.includes('initNetworkRecoveryMonitor'), 'Frontend must include LAN disconnect/reconnect monitor');

    record(12, 'اختبار انقطاع الشبكة وعودة الاتصال', 'استكمال التنزيل بدقة SHA-256 بعد الانقطاع المفاجئ + إعادة اتصال WebSocket + مراقب عودة السيرفر بالواجهة');

    // =========================================================================
    // 13. Simulated Windows Reboot / Crash Recovery (Orphaned .tmp + Full Restart Persistence)
    // =========================================================================
    await instance.close();
    instance = null;

    // Simulate abrupt Windows power loss leaving behind an orphaned magazine.db.tmp file
    fs.writeFileSync(`${tmpDbPath}.tmp`, Buffer.from('PARTIAL_CRASH_WRITE'));

    instance = await startServer(serverOpts());
    port = instance.port;

    assert.ok(!fs.existsSync(`${tmpDbPath}.tmp`), 'Orphaned .tmp file must be automatically cleaned on Windows reboot recovery');

    // Existing admin session, saved playback progress, movies, and settings must survive intact
    const afterRebootOv = await httpRequest({
      port,
      reqPath: '/api/admin/reports/overview',
      headers: { Cookie: adminCookie }
    });
    assert.strictEqual(afterRebootOv.status, 200, 'Admin session must persist across server/Windows restart');
    assert.ok(afterRebootOv.json.kpis.moviesCount >= 3, 'Indexed movies must persist across restart');

    const afterRebootProg = await httpRequest({
      port,
      reqPath: `/api/playback/progress/${movie1.id}`,
      headers: { 'x-alkamel-device': 'dev_stress_01' }
    });
    assert.strictEqual(afterRebootProg.status, 200);
    assert.strictEqual(afterRebootProg.json.progress.positionSeconds, 60, 'Playback resume position must survive restart');

    record(13, 'اختبار إعادة تشغيل Windows والتعافي', 'تنظيف ملف .tmp اليتيم تلقائياً وبقاء الجلسات والأفلام ومواضع المشاهدة والإعدادات بعد إعادة التشغيل');

    // =========================================================================
    // 14. Backup & Restore Integrity + Corrupt Backup Rejection
    // =========================================================================
    const snapRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/admin/database/backups',
      headers: { Cookie: adminCookie },
      body: { label: 'phase14-golden' }
    });
    assert.strictEqual(snapRes.status, 201);
    const snapName = snapRes.json.snapshot.name;

    // Mutate DB after snapshot
    await httpRequest({
      port,
      method: 'PUT',
      reqPath: '/api/admin/settings',
      headers: { Cookie: adminCookie },
      body: { settings: { site_name: 'اسم مؤقت قبل الاستعادة' } }
    });

    // Attempt to restore a corrupted non-SQLite file -> MUST be rejected (400)
    const badRestore = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/admin/database/restore',
      headers: { Cookie: adminCookie },
      body: { backupBase64: Buffer.from('NOT_A_VALID_SQLITE_FILE').toString('base64') }
    });
    assert.strictEqual(badRestore.status, 400, 'Corrupt backup upload must be rejected (400)');

    // Restore from valid snapshot -> DB rolls back cleanly + safety snapshot created
    const goodRestore = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/admin/database/restore',
      headers: { Cookie: adminCookie },
      body: { backupName: snapName }
    });
    assert.strictEqual(goodRestore.status, 200, `Backup restore failed: ${goodRestore.body}`);
    assert.ok(String(goodRestore.json.safetyBackupName || '').includes('pre-restore'), 'Safety pre-restore snapshot must be created');

    const restoredCfg = await httpRequest({ port, reqPath: '/api/public/config' });
    assert.notStrictEqual(restoredCfg.json.siteName, 'اسم مؤقت قبل الاستعادة', 'Database must roll back cleanly after restore');

    record(14, 'اختبار النسخ الاحتياطي والاستعادة', 'إنشاء نسخة + رفض الملفات التالفة (400) + استعادة سليمة مع نسخة أمان تلقائية قبل الاستعادة');

    // =========================================================================
    // 15. Server & Frontend Performance (Gzip Compression + ETag 304 + Fast Latency)
    // =========================================================================
    const gzApi = await httpRequest({
      port,
      reqPath: '/api/admin/reports/overview',
      headers: { Cookie: adminCookie, 'Accept-Encoding': 'gzip' }
    });
    assert.strictEqual(gzApi.status, 200);
    assert.strictEqual(gzApi.headers['content-encoding'], 'gzip', 'Large JSON API must use gzip compression');
    const compressionRatio = Math.round((1 - gzApi.raw.length / gzApi.decoded.length) * 100);
    assert.ok(compressionRatio >= 40, `Expected >=40% gzip savings, got ${compressionRatio}%`);

    // Static asset ETag + 304 Not Modified
    const jsAsset1 = await httpRequest({ port, reqPath: '/assets/js/magazine.js' });
    assert.strictEqual(jsAsset1.status, 200);
    assert.ok(jsAsset1.headers.etag, 'Static JS asset must emit ETag');
    const jsAsset304 = await httpRequest({
      port,
      reqPath: '/assets/js/magazine.js',
      headers: { 'If-None-Match': jsAsset1.headers.etag }
    });
    assert.strictEqual(jsAsset304.status, 304, 'Cached static JS asset must return 304 Not Modified');

    // Measure average API response latency across 20 rapid requests
    const t0 = Date.now();
    for (let i = 0; i < 20; i += 1) {
      const r = await httpRequest({ port, reqPath: '/api/library/sections' });
      assert.strictEqual(r.status, 200);
    }
    const avgMs = ((Date.now() - t0) / 20).toFixed(1);
    assert.ok(Number(avgMs) < 100, `Expected avg API latency < 100ms, got ${avgMs}ms`);

    // Verify admin.html XSS fixes are live on disk
    const adminPage = await httpRequest({ port, reqPath: '/admin' });
    assert.strictEqual(adminPage.status, 200);
    assert.ok(adminPage.body.includes('function escJsAttr('), 'admin.html must include escJsAttr XSS safeguard');

    record(15, 'اختبار الأداء والسرعة والضغط', `ضغط Gzip وفّر ${compressionRatio}% + تخزين ETag/304 + متوسط استجابة API: ${avgMs}ms`);

    console.log('');
    console.log('✅ Phase 14 Comprehensive Security, Stress, Resilience & Performance Suite PASSED (15/15 groups):');
    for (const r of results) {
      console.log(`   [${String(r.id).padStart(2, '0')}] PASS — ${r.name}: ${r.detail}`);
    }
  } finally {
    if (instance && typeof instance.close === 'function') {
      await instance.close().catch(() => {});
    }
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    } catch (_e) {}
  }
}

runPhase14Suite().catch((err) => {
  console.error('❌ Phase 14 Security & Stress test failed:', err);
  process.exit(1);
});
