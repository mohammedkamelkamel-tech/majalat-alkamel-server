'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const { startServer } = require('../server');

// Minimal valid 1x1 PNG data URL for announcement image attachment test
const SAMPLE_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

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

function connectWs({ port, reqPath = '/ws/chat', headers = {} }) {
  return new Promise((resolve, reject) => {
    const wsKey = crypto.randomBytes(16).toString('base64');
    const expectedAccept = crypto
      .createHash('sha1')
      .update(wsKey + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
      .digest('base64');

    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: reqPath,
      method: 'GET',
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': wsKey,
        Origin: `http://127.0.0.1:${port}`,
        ...headers
      }
    });

    req.on('response', (res) => {
      res.on('error', () => {});
      res.resume();
      reject(new Error(`WS upgrade rejected with HTTP ${res.statusCode}`));
    });
    req.on('socket', (sock) => {
      sock.on('error', () => {});
    });
    req.on('error', reject);

    req.on('upgrade', (res, socket, head) => {
      socket.on('error', () => {});
      if (res.headers['sec-websocket-accept'] !== expectedAccept) {
        socket.destroy();
        return reject(new Error('Invalid Sec-WebSocket-Accept'));
      }
      let buf = head && head.length ? Buffer.from(head) : Buffer.alloc(0);
      const events = [];
      const waiters = [];

      function notify(msg) {
        events.push(msg);
        for (let i = waiters.length - 1; i >= 0; i -= 1) {
          const w = waiters[i];
          if (w.predicate(msg)) {
            clearTimeout(w.timer);
            waiters.splice(i, 1);
            w.resolve(msg);
          }
        }
      }

      function parseFrames() {
        while (buf.length >= 2) {
          const opcode = buf[0] & 0x0f;
          const masked = (buf[1] & 0x80) !== 0;
          let len = buf[1] & 0x7f;
          let offset = 2;
          if (len === 126) {
            if (buf.length < 4) return;
            len = buf.readUInt16BE(2);
            offset = 4;
          } else if (len === 127) {
            if (buf.length < 10) return;
            len = Number(buf.readBigUInt64BE(2));
            offset = 10;
          }
          const total = offset + (masked ? 4 : 0) + len;
          if (buf.length < total) return;
          const payload = buf.subarray(offset + (masked ? 4 : 0), total);
          buf = buf.subarray(total);
          if (opcode === 0x1) {
            try { notify(JSON.parse(payload.toString('utf8'))); } catch (_e) {}
          } else if (opcode === 0x8) {
            try { socket.end(); } catch (_e) {}
          }
        }
      }

      socket.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        parseFrames();
      });

      const client = {
        events,
        waitFor(predicate, timeoutMs = 4000) {
          const existing = events.find(predicate);
          if (existing) return Promise.resolve(existing);
          return new Promise((resWait, rejWait) => {
            const timer = setTimeout(() => {
              const idx = waiters.findIndex((w) => w.resolve === resWait);
              if (idx >= 0) waiters.splice(idx, 1);
              rejWait(new Error(`Timed out waiting for WS event (received: ${events.map((e) => e.type).join(', ')})`));
            }, timeoutMs);
            waiters.push({ predicate, resolve: resWait, timer });
          });
        },
        close() {
          try { socket.destroy(); } catch (_e) {}
        }
      };

      parseFrames();
      resolve(client);
    });

    req.end();
  });
}

const { createSafeTestTempDir } = require('./test-tmp');

async function run() {
  const tempRoot = createSafeTestTempDir('alkamel-phase12-');
  const tmpDbPath = path.join(tempRoot, 'magazine.db');
  const tmpBackupsDir = path.join(tempRoot, 'backups');
  const libraryDir = path.join(tempRoot, 'movies_lib');
  fs.mkdirSync(libraryDir, { recursive: true });

  // Create a movie folder inside libraryDir for auto-scan notification test
  const movieFolder = path.join(libraryDir, 'فيلم الإشعار التلقائي 2025');
  fs.mkdirSync(movieFolder, { recursive: true });
  fs.writeFileSync(path.join(movieFolder, 'movie.mp4'), Buffer.from('00000018667479706d703432', 'hex'));

  const adminPass = `Adm12-${crypto.randomBytes(6).toString('hex')}`;
  const userAPass = `UsrA12-${crypto.randomBytes(6).toString('hex')}`;
  const userBPass = `UsrB12-${crypto.randomBytes(6).toString('hex')}`;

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
  let port = instance.port;

  let wsAdmin = null;
  let wsUserA = null;
  let wsUserB = null;

  try {
    // ------------------------------------------------------------------------
    // 1. Setup Admin + Create Two Regular Users (Ali & Omar) + Verify RBAC
    // ------------------------------------------------------------------------
    const setupRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/admin/auth/setup',
      body: { username: 'admin12', password: adminPass, displayName: 'مدير الإشعارات' }
    });
    assert.strictEqual(setupRes.status, 201, `Admin setup should succeed: ${setupRes.body}`);
    const adminCookie = extractCookiePair(setupRes.headers['set-cookie'], 'alkamel_admin_sid');
    assert.ok(adminCookie, 'Admin session cookie required');

    const createUserA = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/admin/users',
      headers: { Cookie: adminCookie },
      body: { username: 'ali_user', displayName: 'علي', password: userAPass, role: 'user' }
    });
    assert.strictEqual(createUserA.status, 201, `User A creation should succeed: ${createUserA.body}`);
    const userAId = createUserA.json.user.id;

    const createUserB = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/admin/users',
      headers: { Cookie: adminCookie },
      body: { username: 'omar_user', displayName: 'عمر', password: userBPass, role: 'user' }
    });
    assert.strictEqual(createUserB.status, 201, `User B creation should succeed: ${createUserB.body}`);

    const loginA = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/auth/login',
      body: { username: 'ali_user', password: userAPass }
    });
    assert.strictEqual(loginA.status, 200, `User A login failed: ${loginA.body}`);
    const cookieA = extractCookiePair(loginA.headers['set-cookie'], 'alkamel_admin_sid');

    const loginB = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/auth/login',
      body: { username: 'omar_user', password: userBPass }
    });
    assert.strictEqual(loginB.status, 200, `User B login failed: ${loginB.body}`);
    const cookieB = extractCookiePair(loginB.headers['set-cookie'], 'alkamel_admin_sid');

    // Non-admin user MUST be blocked from all admin notification/announcement routes
    const unauthOverview = await httpRequest({ port, reqPath: '/api/admin/notifications/overview', headers: { Cookie: cookieA } });
    assert.strictEqual(unauthOverview.status, 403, 'Regular user must get 403 on admin notifications overview');

    const unauthCreateAnn = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/admin/announcements',
      headers: { Cookie: cookieA },
      body: { title: 'محاولة غير مصرح بها' }
    });
    assert.strictEqual(unauthCreateAnn.status, 403, 'Regular user must get 403 creating announcements');

    const unauthSendNotif = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/admin/notifications',
      headers: { Cookie: cookieA },
      body: { title: 'إشعار غير مصرح' }
    });
    assert.strictEqual(unauthSendNotif.status, 403, 'Regular user must get 403 sending admin notifications');

    // Connect live WebSockets for Admin, User A, and User B
    wsAdmin = await connectWs({ port, headers: { Cookie: adminCookie } });
    await wsAdmin.waitFor((e) => e.type === 'chat:welcome');
    wsUserA = await connectWs({ port, headers: { Cookie: cookieA } });
    await wsUserA.waitFor((e) => e.type === 'chat:welcome');
    wsUserB = await connectWs({ port, headers: { Cookie: cookieB } });
    await wsUserB.waitFor((e) => e.type === 'chat:welcome');

    // ------------------------------------------------------------------------
    // 2. Requirement 1: Automatic Notification When Publishing New Content + Auto-Scan
    // ------------------------------------------------------------------------
    const secRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/admin/sections',
      headers: { Cookie: adminCookie },
      body: { name: 'قسم السينما العربية', scanPaths: [libraryDir], autoScanEnabled: false, isHidden: false }
    });
    assert.strictEqual(secRes.status, 201, `Section creation should succeed: ${secRes.body}`);
    const sectionId = secRes.json.section.id;

    // Publish a new content item -> must emit automatic notification:new over WebSocket
    const itemRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/admin/items',
      headers: { Cookie: adminCookie },
      body: {
        sectionId,
        title: 'فيلم ليلة القمر 2025',
        itemType: 'movie',
        description: 'عرض أول حصري داخل مجلة الكامل',
        isHidden: false
      }
    });
    assert.strictEqual(itemRes.status, 201, `Item creation should succeed: ${itemRes.body}`);

    const liveNewContentEvent = await wsUserA.waitFor(
      (e) => e.type === 'notification:new' && e.notification?.type === 'new_content' && e.notification.title.includes('فيلم ليلة القمر 2025')
    );
    assert.ok(liveNewContentEvent.notification.internalLink.startsWith('#/item/'), 'Auto-notification must carry safe internal link');

    // Sync section -> auto-scan adds the movie from disk and emits auto-scan notification
    const syncRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: `/api/admin/sections/${sectionId}/sync`,
      headers: { Cookie: adminCookie },
      body: {}
    });
    assert.strictEqual(syncRes.status, 200, `Section sync should succeed: ${syncRes.body}`);
    assert.ok(Number(syncRes.json.summary?.addedCount || 0) >= 1, 'Sync must index the movie folder on disk');
    const liveAutoScanEvent = await wsUserA.waitFor(
      (e) => e.type === 'notification:new' && e.notification?.type === 'new_content' && e.notification.title.includes('قسم السينما العربية')
    );
    assert.ok(liveAutoScanEvent, 'Auto-scan should generate live new_content notification');

    // ------------------------------------------------------------------------
    // 3. Requirement 2 & 11: Targeted Admin Notifications + Privacy Isolation + Read Tracking
    // ------------------------------------------------------------------------
    const targetedRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/admin/notifications',
      headers: { Cookie: adminCookie },
      body: {
        title: 'رسالة إدارية خاصة لعلي',
        body: 'تمت ترقية صلاحيات الوصول الخاصة بك.',
        level: 'urgent',
        targetUserId: userAId,
        internalLink: `#/section/${sectionId}`
      }
    });
    assert.strictEqual(targetedRes.status, 201, `Targeted notification failed: ${targetedRes.body}`);
    const targetedNotifId = targetedRes.json.notification.id;

    // User A receives targeted notification live via WebSocket
    const wsTargetedForA = await wsUserA.waitFor(
      (e) => e.type === 'notification:new' && e.notification?.id === targetedNotifId
    );
    assert.strictEqual(wsTargetedForA.notification.title, 'رسالة إدارية خاصة لعلي');

    // User B MUST NOT see User A's targeted notification in WS or HTTP bootstrap
    const bootA = await httpRequest({ port, reqPath: '/api/notifications/bootstrap', headers: { Cookie: cookieA } });
    const bootB = await httpRequest({ port, reqPath: '/api/notifications/bootstrap', headers: { Cookie: cookieB } });
    assert.strictEqual(bootA.status, 200);
    assert.strictEqual(bootB.status, 200);
    assert.ok(bootA.json.notifications.some((n) => n.id === targetedNotifId), 'User A must see their targeted notification');
    assert.ok(!bootB.json.notifications.some((n) => n.id === targetedNotifId), 'User B must NOT see User A targeted notification');
    assert.ok(!wsUserB.events.some((e) => e.type === 'notification:new' && e.notification?.id === targetedNotifId), 'User B WS must NOT receive User A targeted notification');

    // Mark single notification read and mark all read
    assert.ok(bootA.json.unreadCount >= 3, 'User A should have unread notifications');
    const markOne = await httpRequest({
      port,
      method: 'POST',
      reqPath: `/api/notifications/${targetedNotifId}/read`,
      headers: { Cookie: cookieA },
      body: {}
    });
    assert.strictEqual(markOne.status, 200);

    const markAll = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/notifications/read-all',
      headers: { Cookie: cookieA },
      body: {}
    });
    assert.strictEqual(markAll.status, 200);

    const bootAAfterRead = await httpRequest({ port, reqPath: '/api/notifications/bootstrap', headers: { Cookie: cookieA } });
    assert.strictEqual(bootAAfterRead.json.unreadCount, 0, 'Unread count must be 0 after mark-all-read');

    // ------------------------------------------------------------------------
    // 4. Requirement 7 (Security): Strict Internal Link Validation
    // ------------------------------------------------------------------------
    for (const badLink of ['javascript:alert(1)', 'https://evil.example.com/phish', 'data:text/html,<h1>x</h1>', '//evil.com']) {
      const badRes = await httpRequest({
        port,
        method: 'POST',
        reqPath: '/api/admin/announcements',
        headers: { Cookie: adminCookie },
        body: { title: 'اختبار رابط غير آمن', internalLink: badLink }
      });
      assert.strictEqual(badRes.status, 400, `Unsafe link "${badLink}" must be rejected with 400`);
    }

    // ------------------------------------------------------------------------
    // 5. Requirements 3, 4, 5, 6, 7: Popup Announcements (Active + Image + Internal Link + Scheduled Future + Expired)
    // ------------------------------------------------------------------------
    const activeAnnRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/admin/announcements',
      headers: { Cookie: adminCookie },
      body: {
        title: 'عرض خاص لأفلام 2025',
        body: 'تمت إضافة مجموعة مميزة من أحدث الأفلام العربية.',
        imageDataUrl: SAMPLE_PNG_DATA_URL,
        internalLink: `#/section/${sectionId}`,
        ctaLabel: 'تصفح القسم الآن',
        durationMinutes: 120,
        displaySeconds: 15,
        maxShowsPerUser: 1,
        cooldownMinutes: 1440,
        priority: 'important'
      }
    });
    assert.strictEqual(activeAnnRes.status, 201, `Active popup announcement creation must succeed: ${activeAnnRes.body}`);
    const activeAnn = activeAnnRes.json.announcement;
    assert.strictEqual(activeAnn.lifecycleState, 'active');
    assert.ok(activeAnn.imageUrl.startsWith('/uploads/announcements/'), 'Attached image URL must be served locally');
    assert.strictEqual(activeAnn.internalLink, `#/section/${sectionId}`);
    assert.strictEqual(activeAnn.displaySeconds, 15);

    // Live WebSocket announcement:active broadcast
    const wsAnnLive = await wsUserA.waitFor(
      (e) => e.type === 'announcement:active' && e.announcement?.id === activeAnn.id
    );
    assert.strictEqual(wsAnnLive.announcement.title, 'عرض خاص لأفلام 2025');

    // Verify attached announcement image is actually served over HTTP
    const imgRes = await httpRequest({ port, reqPath: activeAnn.imageUrl });
    assert.strictEqual(imgRes.status, 200, 'Announcement image must return HTTP 200');
    assert.ok(String(imgRes.headers['content-type'] || '').includes('image/png'), 'Image must be image/png');

    // Create a FUTURE scheduled announcement (starts in +2 hours) -> must NOT appear in active list yet
    const futureStart = Date.now() + 2 * 60 * 60 * 1000;
    const scheduledRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/admin/announcements',
      headers: { Cookie: adminCookie },
      body: {
        title: 'إعلان مجدول للمستقبل',
        body: 'يظهر بعد ساعتين فقط.',
        startsAtMs: futureStart,
        durationMinutes: 60
      }
    });
    assert.strictEqual(scheduledRes.status, 201);
    assert.strictEqual(scheduledRes.json.announcement.lifecycleState, 'scheduled', 'Future announcement must be scheduled');
    const scheduledId = scheduledRes.json.announcement.id;

    // Create an ALREADY EXPIRED announcement (started 2 hours ago, ended 1 hour ago)
    const pastStart = Date.now() - 2 * 60 * 60 * 1000;
    const pastEnd = Date.now() - 1 * 60 * 60 * 1000;
    const expiredRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/admin/announcements',
      headers: { Cookie: adminCookie },
      body: {
        title: 'إعلان منتهي المدة',
        startsAtMs: pastStart,
        endsAtMs: pastEnd
      }
    });
    assert.strictEqual(expiredRes.status, 201);
    assert.strictEqual(expiredRes.json.announcement.lifecycleState, 'expired', 'Past announcement must be expired');
    const expiredId = expiredRes.json.announcement.id;

    // Check active announcements for User A: ONLY activeAnn should be eligible (not scheduled, not expired)
    const activeForA = await httpRequest({ port, reqPath: '/api/announcements/active', headers: { Cookie: cookieA } });
    assert.strictEqual(activeForA.status, 200);
    assert.strictEqual(activeForA.json.announcements.length, 1);
    assert.strictEqual(activeForA.json.announcements[0].id, activeAnn.id);

    // ------------------------------------------------------------------------
    // 6. Requirement 10: Anti-Repeat Enforcement (No Annoying Popups)
    // ------------------------------------------------------------------------
    const trackImp = await httpRequest({
      port,
      method: 'POST',
      reqPath: `/api/announcements/${activeAnn.id}/track`,
      headers: { Cookie: cookieA },
      body: { event: 'impression' }
    });
    assert.strictEqual(trackImp.status, 200);

    const trackClick = await httpRequest({
      port,
      method: 'POST',
      reqPath: `/api/announcements/${activeAnn.id}/track`,
      headers: { Cookie: cookieA },
      body: { event: 'click' }
    });
    assert.strictEqual(trackClick.status, 200);

    // User A must NOT see activeAnn again (maxShowsPerUser = 1 & cooldown = 1440m)
    const activeForAAfter = await httpRequest({ port, reqPath: '/api/announcements/active', headers: { Cookie: cookieA } });
    assert.strictEqual(activeForAAfter.json.announcements.length, 0, 'Anti-repeat must suppress announcement for User A after impression');

    // User B (who hasn't seen it yet) MUST still see activeAnn
    const activeForB = await httpRequest({ port, reqPath: '/api/announcements/active', headers: { Cookie: cookieB } });
    assert.strictEqual(activeForB.json.announcements.length, 1, 'User B should still receive active announcement once');
    assert.strictEqual(activeForB.json.announcements[0].id, activeAnn.id);

    // ------------------------------------------------------------------------
    // 7. Requirements 8 & 9: Stop / Resume Announcement + Live Stop Push + Full History & Analytics
    // ------------------------------------------------------------------------
    const stopRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: `/api/admin/announcements/${activeAnn.id}/stop`,
      headers: { Cookie: adminCookie },
      body: {}
    });
    assert.strictEqual(stopRes.status, 200);
    assert.strictEqual(stopRes.json.announcement.lifecycleState, 'stopped');

    const wsStopped = await wsUserB.waitFor(
      (e) => e.type === 'announcement:stopped' && Number(e.announcementId) === activeAnn.id
    );
    assert.ok(wsStopped, 'Stopping announcement must push announcement:stopped live over WebSocket');

    // User B must no longer get the stopped announcement
    const activeForBAfterStop = await httpRequest({ port, reqPath: '/api/announcements/active', headers: { Cookie: cookieB } });
    assert.strictEqual(activeForBAfterStop.json.announcements.length, 0, 'Stopped announcement must disappear for all users');

    // Admin overview history contains active/stopped, scheduled, expired + tracked views & clicks
    const overviewRes = await httpRequest({
      port,
      reqPath: '/api/admin/notifications/overview',
      headers: { Cookie: adminCookie }
    });
    assert.strictEqual(overviewRes.status, 200);
    const historyIds = overviewRes.json.announcements.map((a) => a.id);
    assert.ok(historyIds.includes(activeAnn.id) && historyIds.includes(scheduledId) && historyIds.includes(expiredId), 'History must include stopped, scheduled, and expired announcements');
    const trackedAnn = overviewRes.json.announcements.find((a) => a.id === activeAnn.id);
    assert.strictEqual(trackedAnn.viewsCount, 1, 'Views analytics must be recorded');
    assert.strictEqual(trackedAnn.clicksCount, 1, 'Clicks analytics must be recorded');

    // Resume stopped announcement -> becomes active again
    const resumeRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: `/api/admin/announcements/${activeAnn.id}/resume`,
      headers: { Cookie: adminCookie },
      body: {}
    });
    assert.strictEqual(resumeRes.status, 200);
    assert.strictEqual(resumeRes.json.announcement.lifecycleState, 'active');

    // ------------------------------------------------------------------------
    // 8. Requirement 12: User Preferences & Admin Global Controls
    // ------------------------------------------------------------------------
    const prefsRes = await httpRequest({
      port,
      method: 'PUT',
      reqPath: '/api/notifications/preferences',
      headers: { Cookie: cookieB },
      body: { enabled: true, newContentEnabled: false, adminNoticesEnabled: true, popupsEnabled: false, soundEnabled: true }
    });
    assert.strictEqual(prefsRes.status, 200);
    assert.strictEqual(prefsRes.json.preferences.newContentEnabled, false);
    assert.strictEqual(prefsRes.json.preferences.soundEnabled, true);

    const bootBFiltered = await httpRequest({ port, reqPath: '/api/notifications/bootstrap', headers: { Cookie: cookieB } });
    assert.ok(!bootBFiltered.json.notifications.some((n) => n.type === 'new_content'), 'User B should not see new_content notifications when disabled');

    const adminCfgRes = await httpRequest({
      port,
      method: 'PUT',
      reqPath: '/api/admin/notifications/settings',
      headers: { Cookie: adminCookie },
      body: { popupsEnabled: false, notifyOnNewContent: false, popupDefaultMaxShows: 2, popupDefaultCooldownMinutes: 60 }
    });
    assert.strictEqual(adminCfgRes.status, 200);
    assert.strictEqual(adminCfgRes.json.settings.popupsEnabled, false);

    const activeWhenGloballyOff = await httpRequest({ port, reqPath: '/api/announcements/active', headers: { Cookie: cookieB } });
    assert.strictEqual(activeWhenGloballyOff.json.announcements.length, 0, 'No popups should be served when globally disabled by admin');

    // ------------------------------------------------------------------------
    // 9. Verify Magazine Frontend HTML & JS Assets Serve Cleanly
    // ------------------------------------------------------------------------
    const indexHtml = await httpRequest({ port, reqPath: '/' });
    assert.strictEqual(indexHtml.status, 200);
    assert.ok(indexHtml.body.includes('id="openNotifBtn"'), 'Index HTML must render topbar bell button');
    assert.ok(indexHtml.body.includes('id="announcementPopupModal"'), 'Index HTML must render popup announcement modal');
    assert.ok(indexHtml.body.includes('/assets/js/notifications.js'), 'Index HTML must load notifications.js');

    const notifJs = await httpRequest({ port, reqPath: '/assets/js/notifications.js' });
    assert.strictEqual(notifJs.status, 200);

    // ------------------------------------------------------------------------
    // 10. Restart Persistence Check (SQLite Durability Across Server Restart)
    // ------------------------------------------------------------------------
    wsAdmin.close();
    wsUserA.close();
    wsUserB.close();
    await instance.close();

    instance = await startServer(startOptions());
    port = instance.port;

    const loginAdminAgain = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/admin/auth/login',
      body: { username: 'admin12', password: adminPass }
    });
    assert.strictEqual(loginAdminAgain.status, 200, `Admin re-login failed: ${loginAdminAgain.body}`);
    const adminCookie2 = extractCookiePair(loginAdminAgain.headers['set-cookie'], 'alkamel_admin_sid');

    const overviewAfterRestart = await httpRequest({
      port,
      reqPath: '/api/admin/notifications/overview',
      headers: { Cookie: adminCookie2 }
    });
    assert.strictEqual(overviewAfterRestart.status, 200);
    assert.ok(overviewAfterRestart.json.announcements.length >= 3, 'Announcements history must persist across restart');
    assert.ok(overviewAfterRestart.json.notifications.length >= 3, 'Notifications must persist across restart');
    assert.strictEqual(overviewAfterRestart.json.settings.popupDefaultMaxShows, 2, 'Notification settings must persist across restart');

    // Cleanup uploaded test announcement image so workspace stays spotless
    await httpRequest({
      port,
      method: 'DELETE',
      reqPath: `/api/admin/announcements/${activeAnn.id}`,
      headers: { Cookie: adminCookie2 }
    });

    console.log('✅ Phase 12 Notifications & Scheduled Popup Announcements Test Passed (10/10 verification groups)!');
  } finally {
    if (wsAdmin) wsAdmin.close();
    if (wsUserA) wsUserA.close();
    if (wsUserB) wsUserB.close();
    if (instance && typeof instance.close === 'function') {
      await instance.close().catch(() => {});
    }
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    } catch (_e) {}
  }
}

run().catch((err) => {
  console.error('❌ Phase 12 test failed:', err);
  process.exit(1);
});
