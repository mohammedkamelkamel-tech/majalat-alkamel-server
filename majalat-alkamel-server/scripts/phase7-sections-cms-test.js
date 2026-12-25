'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const { startServer } = require('../server');

// Valid 1x1 transparent PNG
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

async function loginAs(port, username, password) {
  const res = await httpRequest({
    port,
    method: 'POST',
    reqPath: '/api/admin/auth/login',
    headers: { 'X-Requested-With': 'XMLHttpRequest' },
    body: { username, password, remember: true }
  });
  assert.strictEqual(res.status, 200, `Expected login success for ${username}, got ${res.status}: ${res.body}`);
  const cookie = extractCookiePair(res.headers['set-cookie'], 'alkamel_admin_sid');
  assert.ok(cookie, `Missing session cookie for ${username}`);
  return { Cookie: cookie, 'X-Requested-With': 'XMLHttpRequest' };
}

const { createSafeTestTempDir } = require('./test-tmp');

async function runPhase7Tests() {
  const tmpDir = createSafeTestTempDir('alkamel-phase7-');
  const tmpDbPath = path.join(tmpDir, 'magazine.db');
  const tmpBackupsDir = path.join(tmpDir, 'backups');
  const tmpVideoDir = path.join(tmpDir, 'media_video');
  fs.mkdirSync(tmpVideoDir, { recursive: true });
  const sampleVideoPath = path.join(tmpVideoDir, 'clip_2025.mp4');
  fs.writeFileSync(sampleVideoPath, Buffer.alloc(4096, 0x41));

  const adminPassword = `P7-${crypto.randomBytes(6).toString('hex')}`;
  const createdUploadPaths = [];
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

    // 0. Setup initial admin account
    const setupRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/admin/auth/setup',
      headers: { 'X-Requested-With': 'XMLHttpRequest' },
      body: { username: 'admin', displayName: 'مدير مجلة الكامل', password: adminPassword, remember: true }
    });
    assert.strictEqual(setupRes.status, 201, `Setup failed: ${setupRes.body}`);
    const adminCookie = extractCookiePair(setupRes.headers['set-cookie'], 'alkamel_admin_sid');
    assert.ok(adminCookie, 'Missing admin session cookie');
    let adminHdrs = { Cookie: adminCookie, 'X-Requested-With': 'XMLHttpRequest' };

    // ----------------------------------------------------------------------
    // Req 1, 2, 5: Create main & nested subsections, edit name/icon/cover, prevent cycles
    // ----------------------------------------------------------------------
    const secNewsRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/admin/sections',
      headers: adminHdrs,
      body: {
        name: 'الأخبار والتقارير',
        subtitle: 'تغطية محلية سريعة',
        sectionType: 'articles',
        icon: 'newspaper',
        gradient: 'from-sky-500 to-indigo-600'
      }
    });
    assert.strictEqual(secNewsRes.status, 201, `Create secNews failed: ${secNewsRes.body}`);
    const secNewsId = secNewsRes.json.section.id;

    const secMediaRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/admin/sections',
      headers: adminHdrs,
      body: {
        name: 'معرض الوسائط والملفات',
        subtitle: 'صور وفيديو وملفات وروابط',
        sectionType: 'gallery',
        icon: 'image',
        gradient: 'from-emerald-500 to-teal-600',
        scanPaths: [tmpVideoDir],
        autoScanEnabled: false,
        posterDataUrl: `data:image/png;base64,${TINY_PNG_BASE64}`
      }
    });
    assert.strictEqual(secMediaRes.status, 201, `Create secMedia failed: ${secMediaRes.body}`);
    const secMediaId = secMediaRes.json.section.id;
    assert.ok(secMediaRes.json.section.posterUrl && secMediaRes.json.section.posterUrl.startsWith('/uploads/posters/'),
      'Section cover poster should be saved and returned');

    // Verify uploaded section cover is served
    const coverGet = await httpRequest({ port, reqPath: secMediaRes.json.section.posterUrl });
    assert.strictEqual(coverGet.status, 200, 'Section cover image should be served with 200');
    assert.ok(String(coverGet.headers['content-type'] || '').includes('image/png'));
    createdUploadPaths.push(path.join(__dirname, '..', 'public', String(secMediaRes.json.section.posterUrl || '').split('?')[0]));

    // Create nested subsection under secMedia
    const subSecRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/admin/sections',
      headers: adminHdrs,
      body: {
        name: 'لقطات مميزة 2025',
        parentId: secMediaId,
        sectionType: 'gallery',
        icon: 'star',
        gradient: 'from-amber-500 to-orange-600'
      }
    });
    assert.strictEqual(subSecRes.status, 201, `Create subsection failed: ${subSecRes.body}`);
    const subSecId = subSecRes.json.section.id;

    // Edit section name, icon, subtitle
    const editSecRes = await httpRequest({
      port,
      method: 'PUT',
      reqPath: `/api/admin/sections/${secNewsId}`,
      headers: adminHdrs,
      body: {
        name: 'مجلة المقالات والتقارير',
        icon: 'book',
        subtitle: 'مقالات محلية محدثة'
      }
    });
    assert.strictEqual(editSecRes.status, 200, `Edit section failed: ${editSecRes.body}`);
    assert.strictEqual(editSecRes.json.section.title, 'مجلة المقالات والتقارير');
    assert.strictEqual(editSecRes.json.section.icon, 'book');

    // Prevent circular parent assignment (secMedia -> parent = subSecId)
    const cycleRes = await httpRequest({
      port,
      method: 'PUT',
      reqPath: `/api/admin/sections/${secMediaId}`,
      headers: adminHdrs,
      body: { parentId: subSecId }
    });
    assert.strictEqual(cycleRes.status, 400, 'Circular parent assignment must be rejected with 400');

    // Verify nested tree returned dynamically by /api/library/sections
    const treeRes = await httpRequest({ port, reqPath: '/api/library/sections' });
    assert.strictEqual(treeRes.status, 200);
    const mediaNode = treeRes.json.sections.find((s) => s.id === secMediaId);
    assert.ok(mediaNode, 'secMedia should appear at root of /api/library/sections');
    assert.ok(Array.isArray(mediaNode.children) && mediaNode.children.some((c) => c.id === subSecId),
      'Subsection should appear nested inside parent children');

    // ----------------------------------------------------------------------
    // Req 3: Drag-and-drop section reordering persisted in DB
    // ----------------------------------------------------------------------
    const reorderRes = await httpRequest({
      port,
      method: 'PUT',
      reqPath: '/api/admin/sections/reorder',
      headers: adminHdrs,
      body: { orderedIds: [secMediaId, secNewsId] }
    });
    assert.strictEqual(reorderRes.status, 200, `Reorder failed: ${reorderRes.body}`);

    const afterOrderTree = await httpRequest({ port, reqPath: '/api/library/sections' });
    const rootIds = afterOrderTree.json.sections.map((s) => s.id);
    assert.ok(rootIds.indexOf(secMediaId) < rootIds.indexOf(secNewsId),
      'Reordered sections must reflect new drag-and-drop order in public API');

    // ----------------------------------------------------------------------
    // Req 6, 7, 8: Add content of ALL types (Image, Video, Link, File) with Title & Description
    // ----------------------------------------------------------------------
    // 1) Image item via direct upload (in subsection)
    const imgItemRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/admin/items',
      headers: adminHdrs,
      body: {
        sectionId: subSecId,
        title: 'صورة غروب الكامل',
        description: 'لقطة فوتوغرافية عالية الدقة للمدينة وقت الغروب - كلمة_فريدة_صورة',
        itemType: 'image',
        fileDataUrl: `data:image/png;base64,${TINY_PNG_BASE64}`,
        fileName: 'sunset.png',
        isFeatured: true,
        featuredOrder: 1
      }
    });
    assert.strictEqual(imgItemRes.status, 201, `Create image item failed: ${imgItemRes.body}`);
    const imgItemId = imgItemRes.json.item.id;

    // Serve uploaded image via /media/item/:id
    const imgServe = await httpRequest({ port, reqPath: `/media/item/${imgItemId}` });
    assert.strictEqual(imgServe.status, 200, 'Uploaded image must be served via /media/item/:id');
    assert.ok(String(imgServe.headers['content-type'] || '').includes('image/png'));

    // 2) Video item (local disk file -> HTTP Range 206)
    const vidItemRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/admin/items',
      headers: adminHdrs,
      body: {
        sectionId: secMediaId,
        title: 'فيديو وثائقي محلي',
        description: 'مقطع فيديو من الأرشيف المحلي داخل قسم الوسائط',
        itemType: 'video',
        fullPath: sampleVideoPath,
        isFeatured: true,
        featuredOrder: 2
      }
    });
    assert.strictEqual(vidItemRes.status, 201, `Create video item failed: ${vidItemRes.body}`);
    const vidItemId = vidItemRes.json.item.id;
    const vidRangeRes = await httpRequest({
      port,
      reqPath: `/stream/item/${vidItemId}`,
      headers: { Range: 'bytes=0-255' }
    });
    assert.strictEqual(vidRangeRes.status, 206, 'Video item must support 206 Range streaming');

    // 3) External Link item (valid https accepted, javascript: rejected)
    const badLinkRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/admin/items',
      headers: adminHdrs,
      body: {
        sectionId: secMediaId,
        title: 'رابط ضار',
        description: 'يجب رفضه',
        itemType: 'link',
        externalUrl: 'javascript:alert(1)'
      }
    });
    assert.strictEqual(badLinkRes.status, 400, 'Unsafe javascript: URL must be rejected with 400');

    const linkItemRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/admin/items',
      headers: adminHdrs,
      body: {
        sectionId: secMediaId,
        title: 'بوابة التعليم المفتوح',
        description: 'دليل روابط تعليمية مفيدة - كلمة_فريدة_رابط',
        itemType: 'link',
        externalUrl: 'https://example.org/alkamel-guide'
      }
    });
    assert.strictEqual(linkItemRes.status, 201, `Create link item failed: ${linkItemRes.body}`);
    const linkItemId = linkItemRes.json.item.id;

    // 4) Uploaded PDF File item
    const fakePdfB64 = Buffer.from('%PDF-1.4\n%Alkamel Phase7 Test\n', 'utf8').toString('base64');
    const fileItemRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/admin/items',
      headers: adminHdrs,
      body: {
        sectionId: secMediaId,
        title: 'دليل المستخدم PDF',
        description: 'ملف إرشادي قابل للتحميل بصيغة PDF',
        itemType: 'download',
        fileDataUrl: `data:application/pdf;base64,${fakePdfB64}`,
        fileName: 'alkamel-manual.pdf'
      }
    });
    assert.strictEqual(fileItemRes.status, 201, `Create PDF file item failed: ${fileItemRes.body}`);
    const fileItemId = fileItemRes.json.item.id;
    const fileDlRes = await httpRequest({ port, reqPath: `/download/item/${fileItemId}` });
    assert.strictEqual(fileDlRes.status, 200, 'Uploaded PDF must be downloadable via /download/item/:id');
    assert.ok(fileDlRes.body.startsWith('%PDF-1.4'));

    // Also add an item in the OTHER section (secNews) to verify scoped search isolation
    const newsItemRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/admin/items',
      headers: adminHdrs,
      body: {
        sectionId: secNewsId,
        title: 'تقرير مشترك عن 2025',
        description: 'مقالة إخبارية فيها كلمة_فريدة_صورة للاختبار العزلي',
        itemType: 'article',
        contentText: 'نص مقالة اختبارية'
      }
    });
    assert.strictEqual(newsItemRes.status, 201, `Create news item failed: ${newsItemRes.body}`);
    const newsItemId = newsItemRes.json.item.id;

    // ----------------------------------------------------------------------
    // Req 9: In-Section Scoped Recursive Search (?sectionId=X&q=term)
    // ----------------------------------------------------------------------
    const scopedSearch = await httpRequest({
      port,
      reqPath: `/api/library/browse?sectionId=${secMediaId}&q=${encodeURIComponent('كلمة_فريدة_صورة')}`
    });
    assert.strictEqual(scopedSearch.status, 200);
    assert.strictEqual(scopedSearch.json.searchScope, 'section');
    const scopedIds = scopedSearch.json.items.map((x) => x.itemId || x.id);
    assert.ok(scopedIds.includes(imgItemId), 'In-section search must find items in nested subsections');
    assert.ok(!scopedIds.includes(newsItemId), 'In-section search must NOT leak items from other sections');

    // Global search finds BOTH
    const globalSearch = await httpRequest({
      port,
      reqPath: `/api/library/browse?q=${encodeURIComponent('كلمة_فريدة_صورة')}`
    });
    const globalIds = globalSearch.json.items.map((x) => x.itemId || x.id);
    assert.ok(globalIds.includes(imgItemId) && globalIds.includes(newsItemId),
      'Global search should find matching items across all visible sections');

    // ----------------------------------------------------------------------
    // Req 10: Pin Featured Content to Home Page Showcase
    // ----------------------------------------------------------------------
    const homeBrowse = await httpRequest({ port, reqPath: '/api/library/browse' });
    assert.strictEqual(homeBrowse.status, 200);
    assert.ok(Array.isArray(homeBrowse.json.pinnedFeatured), 'Home page browse must return pinnedFeatured array');
    const pinnedIds = homeBrowse.json.pinnedFeatured.map((p) => p.itemId || p.id);
    assert.strictEqual(pinnedIds[0], imgItemId, 'Featured order #1 should appear first in pinnedFeatured');
    assert.strictEqual(pinnedIds[1], vidItemId, 'Featured order #2 should appear second in pinnedFeatured');

    // ----------------------------------------------------------------------
    // Req 4: Hide & Unhide Sections (cascades to subsections, search, & pinnedFeatured)
    // ----------------------------------------------------------------------
    const hideRes = await httpRequest({
      port,
      method: 'PUT',
      reqPath: `/api/admin/sections/${secMediaId}`,
      headers: adminHdrs,
      body: { isHidden: true }
    });
    assert.strictEqual(hideRes.status, 200);

    const hiddenSectionsRes = await httpRequest({ port, reqPath: '/api/library/sections' });
    assert.ok(!hiddenSectionsRes.json.flatSections.some((s) => s.id === secMediaId || s.id === subSecId),
      'Hiding parent section must hide both parent and its nested subsection from /api/library/sections');

    const hiddenHomeRes = await httpRequest({ port, reqPath: '/api/library/browse' });
    assert.ok(!hiddenHomeRes.json.pinnedFeatured.some((p) => p.id === imgItemId || p.id === vidItemId),
      'Items inside hidden sections must NOT appear in pinnedFeatured');

    const hiddenSearchRes = await httpRequest({
      port,
      reqPath: `/api/library/browse?q=${encodeURIComponent('كلمة_فريدة_رابط')}`
    });
    assert.strictEqual(hiddenSearchRes.json.items.length, 0,
      'Items inside hidden sections must NOT appear in public search');

    // Unhide section
    const unhideRes = await httpRequest({
      port,
      method: 'PUT',
      reqPath: `/api/admin/sections/${secMediaId}`,
      headers: adminHdrs,
      body: { isHidden: false }
    });
    assert.strictEqual(unhideRes.status, 200);
    const unhiddenHomeRes = await httpRequest({ port, reqPath: '/api/library/browse' });
    assert.ok(unhiddenHomeRes.json.pinnedFeatured.some((p) => p.id === imgItemId),
      'Unhiding section must restore its pinned featured items');

    // ----------------------------------------------------------------------
    // Req 11: Granular Publishing & Editing Permissions (Roles + Per-Section ACL)
    // ----------------------------------------------------------------------
    const viewerPass = `V-${crypto.randomBytes(4).toString('hex')}`;
    const contribPass = `C-${crypto.randomBytes(4).toString('hex')}`;
    const editorPass = `E-${crypto.randomBytes(4).toString('hex')}`;

    const mkUser = (username, displayName, role, password) =>
      httpRequest({
        port,
        method: 'POST',
        reqPath: '/api/admin/users',
        headers: adminHdrs,
        body: { username, displayName, role, password }
      });

    assert.strictEqual((await mkUser('viewer1', 'مشاهد', 'viewer', viewerPass)).status, 201);
    assert.strictEqual((await mkUser('contrib1', 'مساهم', 'contributor', contribPass)).status, 201);
    assert.strictEqual((await mkUser('editor1', 'محرر', 'editor', editorPass)).status, 201);

    // Restrict secNews so ONLY editor1 can publish/edit in it
    const restrictRes = await httpRequest({
      port,
      method: 'PUT',
      reqPath: `/api/admin/sections/${secNewsId}`,
      headers: adminHdrs,
      body: {
        allowedPublishers: ['user:editor1'],
        allowedEditors: ['user:editor1']
      }
    });
    assert.strictEqual(restrictRes.status, 200);
    assert.deepStrictEqual(restrictRes.json.section.allowedPublishers, ['user:editor1']);

    const viewerHdrs = await loginAs(port, 'viewer1', viewerPass);
    const contribHdrs = await loginAs(port, 'contrib1', contribPass);
    const editorHdrs = await loginAs(port, 'editor1', editorPass);

    // Viewer cannot publish anywhere (403)
    const viewerPub = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/admin/items',
      headers: viewerHdrs,
      body: { sectionId: secMediaId, title: 'محاولة مشاهد', itemType: 'article' }
    });
    assert.strictEqual(viewerPub.status, 403, 'Viewer must be blocked (403) from publishing');

    // Contributor is blocked from restricted secNews (403)
    const contribBlocked = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/admin/items',
      headers: contribHdrs,
      body: { sectionId: secNewsId, title: 'محاولة غير مصرحة', itemType: 'article' }
    });
    assert.strictEqual(contribBlocked.status, 403, 'Contributor must be blocked from restricted section');

    // Editor1 IS allowed in restricted secNews (201)
    const editorAllowed = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/admin/items',
      headers: editorHdrs,
      body: {
        sectionId: secNewsId,
        title: 'خبر من المحرر المصرح',
        description: 'نشر بصلاحية القسم المخصصة',
        itemType: 'article'
      }
    });
    assert.strictEqual(editorAllowed.status, 201, `Editor1 should be allowed to publish in secNews: ${editorAllowed.body}`);

    // Contributor CAN publish in open secMedia (201), CANNOT pin featured (no 'pin' perm)
    const contribPub = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/admin/items',
      headers: contribHdrs,
      body: {
        sectionId: secMediaId,
        title: 'مشاركة المساهم',
        description: 'وصف مشاركة المساهم',
        itemType: 'link',
        externalUrl: 'https://example.org/contrib',
        isFeatured: true
      }
    });
    assert.strictEqual(contribPub.status, 201, `Contributor should publish in open section: ${contribPub.body}`);
    assert.strictEqual(contribPub.json.item.isFeatured, false, 'Contributor without pin permission cannot pin items');
    const contribItemId = contribPub.json.item.id;

    // Contributor CAN edit their own item
    const contribEditOwn = await httpRequest({
      port,
      method: 'PUT',
      reqPath: `/api/admin/items/${contribItemId}`,
      headers: contribHdrs,
      body: { title: 'مشاركة المساهم المحدثة' }
    });
    assert.strictEqual(contribEditOwn.status, 200, 'Contributor should be able to edit their own item');

    // Contributor CANNOT edit admin's item (403)
    const contribEditOther = await httpRequest({
      port,
      method: 'PUT',
      reqPath: `/api/admin/items/${linkItemId}`,
      headers: contribHdrs,
      body: { title: 'تعديل غير مصرح' }
    });
    assert.strictEqual(contribEditOther.status, 403, 'Contributor must get 403 when editing another user item');

    // ----------------------------------------------------------------------
    // Req 12: Dynamic Frontend Verification (No Hardcoded Section Data)
    // ----------------------------------------------------------------------
    const [indexHtml, magJs, adminHtml] = await Promise.all([
      httpRequest({ port, reqPath: '/' }),
      httpRequest({ port, reqPath: '/assets/js/magazine.js' }),
      httpRequest({ port, reqPath: '/admin' })
    ]);
    assert.strictEqual(indexHtml.status, 200);
    assert.ok(indexHtml.body.includes('pinnedFeaturedSection'), 'index.html must include pinned featured showcase');
    assert.ok(indexHtml.body.includes('sectionSearchInput'), 'index.html must include in-section search bar');
    assert.ok(indexHtml.body.includes('imageModal'), 'index.html must include image/file/link preview modal');
    assert.ok(magJs.body.includes('navigateToSectionSearch'), 'magazine.js must support in-section search');
    assert.ok(magJs.body.includes('renderPinnedFeatured'), 'magazine.js must render pinned featured items');
    assert.ok(magJs.body.includes('openImageOrFileModal'), 'magazine.js must open image/file/link modal');
    assert.ok(adminHtml.body.includes('handleSecDrop'), 'admin.html must include drag-and-drop section reordering');
    assert.ok(adminHtml.body.includes('secAclPanel'), 'admin.html must include per-section ACL editor');
    assert.ok(adminHtml.body.includes('userPermModal'), 'admin.html must include granular user permissions modal');

    // ----------------------------------------------------------------------
    // Persistence Across Server Restart + Safe Cleanup of Managed Uploaded Files
    // ----------------------------------------------------------------------
    await instance.close();
    instance = await startServer(startOptions());
    port = instance.port;

    const afterRestartHome = await httpRequest({ port, reqPath: '/api/library/browse' });
    assert.strictEqual(afterRestartHome.status, 200);
    assert.ok(afterRestartHome.json.pinnedFeatured.some((p) => p.id === imgItemId),
      'Pinned featured items must persist across server restart');
    const afterRestartTree = await httpRequest({ port, reqPath: '/api/library/sections' });
    const restartedIds = afterRestartTree.json.sections.map((s) => s.id);
    assert.ok(restartedIds.indexOf(secMediaId) < restartedIds.indexOf(secNewsId),
      'Drag-and-drop section order must persist across server restart');

    // Clean up uploaded items via admin API (also tests managed upload deletion without touching disk video!)
    adminHdrs = await loginAs(port, 'admin', adminPassword);
    assert.strictEqual((await httpRequest({ port, method: 'DELETE', reqPath: `/api/admin/items/${imgItemId}`, headers: adminHdrs })).status, 200);
    assert.strictEqual((await httpRequest({ port, method: 'DELETE', reqPath: `/api/admin/items/${fileItemId}`, headers: adminHdrs })).status, 200);
    assert.strictEqual((await httpRequest({ port, method: 'DELETE', reqPath: `/api/admin/items/${vidItemId}`, headers: adminHdrs })).status, 200);
    assert.ok(fs.existsSync(sampleVideoPath), 'Deleting a disk-linked item must NEVER delete the original file on disk');

    console.log('✅ Phase 7 Magazine Sections CMS, Drag-Drop, Subsections, Media, Search, Pinning & RBAC tests passed!');
  } finally {
    if (instance) {
      await instance.close().catch(() => {});
    }
    for (const p of createdUploadPaths) {
      try { if (fs.existsSync(p)) fs.unlinkSync(p); } catch (_e) {}
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

runPhase7Tests().catch((err) => {
  console.error('❌ Phase 7 test failed:', err);
  process.exit(1);
});
