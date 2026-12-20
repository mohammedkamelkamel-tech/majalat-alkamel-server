'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const { startServer } = require('../server');
const {
  readImageDimensionsSafe,
  parseAllowedExtensions,
  serializeAllowedExtensions,
  evaluateDownloadPermission,
  clearImageMetaCache
} = require('../lib/media-files');

const MOBILE_UA = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36';
const DESKTOP_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

// Build a real, spec-valid PNG buffer with exact width x height in IHDR
function buildValidPngWithDimensions(width, height) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(width, 0);
  ihdrData.writeUInt32BE(height, 4);
  ihdrData[8] = 8; // bit depth
  ihdrData[9] = 2; // RGB color type
  ihdrData[10] = 0;
  ihdrData[11] = 0;
  ihdrData[12] = 0;

  const ihdrLen = Buffer.alloc(4);
  ihdrLen.writeUInt32BE(13, 0);
  const ihdrType = Buffer.from('IHDR', 'ascii');
  const ihdrCrc = Buffer.alloc(4, 0);

  const iendLen = Buffer.alloc(4, 0);
  const iendType = Buffer.from('IEND', 'ascii');
  const iendCrc = Buffer.from([0xae, 0x42, 0x60, 0x82]);

  return Buffer.concat([sig, ihdrLen, ihdrType, ihdrData, ihdrCrc, iendLen, iendType, iendCrc]);
}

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

// Simulates an interrupted download (e.g. mobile Wi-Fi drop after N bytes)
function downloadUntilBytesThenAbort({ port, reqPath, headers = {}, stopAfterBytes }) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let collected = 0;
    let settled = false;

    const req = http.request(
      { hostname: '127.0.0.1', port, path: reqPath, method: 'GET', headers },
      (res) => {
        const meta = { status: res.statusCode, headers: res.headers };
        if (res.socket) {
          res.socket.on('error', () => {});
        }
        res.on('data', (chunk) => {
          if (settled) return;
          const remaining = stopAfterBytes - collected;
          if (remaining > 0) {
            const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
            chunks.push(Buffer.from(slice));
            collected += slice.length;
          }
          if (collected >= stopAfterBytes) {
            settled = true;
            req.destroy();
            resolve({ ...meta, partial: Buffer.concat(chunks) });
          }
        });
        res.on('end', () => {
          if (!settled) {
            settled = true;
            resolve({ ...meta, partial: Buffer.concat(chunks) });
          }
        });
        res.on('error', () => {
          if (!settled) {
            settled = true;
            resolve({ ...meta, partial: Buffer.concat(chunks) });
          }
        });
      }
    );
    req.on('socket', (sock) => {
      sock.on('error', () => {});
    });
    req.on('error', (err) => {
      if (!settled) {
        if (err && (err.code === 'ECONNRESET' || err.code === 'ECONNABORTED')) {
          settled = true;
          resolve({ status: 200, headers: {}, partial: Buffer.concat(chunks) });
          return;
        }
        settled = true;
        reject(err);
      }
    });
    req.end();
  });
}

// Streams a full response while hashing chunks without keeping the payload in RAM
function streamAndHash({ port, reqPath, headers = {} }) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    let bytes = 0;
    const req = http.request(
      { hostname: '127.0.0.1', port, path: reqPath, method: 'GET', headers },
      (res) => {
        res.on('data', (chunk) => {
          bytes += chunk.length;
          hash.update(chunk);
        });
        res.on('end', () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            bytes,
            sha256: hash.digest('hex')
          });
        });
      }
    );
    req.on('error', reject);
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

function writeDeterministicLargeFile(filePath, totalBytes) {
  const fd = fs.openSync(filePath, 'w');
  const hash = crypto.createHash('sha256');
  const blockSize = 1024 * 1024; // 1 MB chunk
  const block = Buffer.alloc(blockSize);
  let written = 0;
  let blockIndex = 0;
  try {
    while (written < totalBytes) {
      const toWrite = Math.min(blockSize, totalBytes - written);
      for (let i = 0; i < toWrite; i += 4) {
        const v = (blockIndex * 2654435761 + i * 17) >>> 0;
        block[i] = v & 0xff;
        if (i + 1 < toWrite) block[i + 1] = (v >>> 8) & 0xff;
        if (i + 2 < toWrite) block[i + 2] = (v >>> 16) & 0xff;
        if (i + 3 < toWrite) block[i + 3] = (v >>> 24) & 0xff;
      }
      const slice = toWrite === blockSize ? block : block.subarray(0, toWrite);
      fs.writeSync(fd, slice, 0, toWrite);
      hash.update(slice);
      written += toWrite;
      blockIndex += 1;
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

const { createSafeTestTempDir } = require('./test-tmp');

async function runPhase10Tests() {
  const tmpDir = createSafeTestTempDir('alkamel-phase10-');
  const tmpDbPath = path.join(tmpDir, 'magazine.db');
  const tmpBackupsDir = path.join(tmpDir, 'backups');
  const filesRoot = path.join(tmpDir, 'media_files');
  const privateRoot = path.join(tmpDir, 'private_files');
  const outsideDir = path.join(tmpDir, 'outside_forbidden');

  fs.mkdirSync(filesRoot, { recursive: true });
  fs.mkdirSync(privateRoot, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  // 1. Real assets on disk
  const heroPngPath = path.join(filesRoot, 'غلاف_العدد_العشرون.png');
  const heroPngBytes = buildValidPngWithDimensions(1280, 720);
  fs.writeFileSync(heroPngPath, heroPngBytes);

  const samplePdfPath = path.join(filesRoot, 'دليل_المجلة.pdf');
  const pdfContent = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\n%%EOF\n', 'utf8');
  fs.writeFileSync(samplePdfPath, pdfContent);

  const arabicTxtPath = path.join(filesRoot, 'ملاحظات_التحرير.txt');
  const arabicTxtContent = 'مرحباً بكم في مجلة الكامل\nالمرحلة العاشرة: إدارة الصور والملفات والتنزيلات.\nيدعم النص العربي بترميز UTF-8 بالكامل.\n';
  fs.writeFileSync(arabicTxtPath, arabicTxtContent, 'utf8');

  // >200 KB log file to test strictly capped 128 KB streamed preview
  const hugeLogPath = path.join(filesRoot, 'سجل_الأحداث_الكبير.log');
  const line = '2026-01-01 12:00:00 [INFO] مجلة الكامل - سطر اختبار للمعاينة المتدفقة بدون تحميل الملف بالكامل في الذاكرة.\n';
  const hugeLogBuf = Buffer.from(line.repeat(2600), 'utf8');
  fs.writeFileSync(hugeLogPath, hugeLogBuf);
  assert.ok(hugeLogBuf.length > 200 * 1024, 'Huge log file must exceed 200 KB');

  const archiveZipPath = path.join(filesRoot, 'ملفات_مرفقة.zip');
  const zipBytes = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), crypto.randomBytes(8192)]);
  fs.writeFileSync(archiveZipPath, zipBytes);

  // Disallowed by default (.bin) & hard-blocked (.ps1)
  const customBinPath = path.join(filesRoot, 'firmware_update.bin');
  const customBinBytes = crypto.randomBytes(4096);
  fs.writeFileSync(customBinPath, customBinBytes);

  const blockedScriptPath = path.join(filesRoot, 'dangerous_script.ps1');
  fs.writeFileSync(blockedScriptPath, 'Write-Host "blocked"\n', 'utf8');

  // Outside secret file + symlink escape inside authorized folder
  const secretOutsidePath = path.join(outsideDir, 'top_secret_file.txt');
  fs.writeFileSync(secretOutsidePath, 'SECRET_OUTSIDE_DATA_DO_NOT_LEAK\n', 'utf8');
  const symlinkEscapePath = path.join(filesRoot, 'escape_link.txt');
  let symlinkCreated = false;
  try {
    fs.symlinkSync(secretOutsidePath, symlinkEscapePath);
    symlinkCreated = true;
  } catch (_e) {
    symlinkCreated = false;
  }

  // Private section image for RBAC check
  const privatePngPath = path.join(privateRoot, 'صورة_قسم_خاص.png');
  fs.writeFileSync(privatePngPath, buildValidPngWithDimensions(800, 600));

  // Real 24 MB binary test file for resumable downloads & low-RAM streaming verification
  const largeFileSize = 24 * 1024 * 1024;
  const largeFilePath = path.join(filesRoot, 'فيلم_تجريبي_كبير.mp4');
  const largeFileSha256 = writeDeterministicLargeFile(largeFilePath, largeFileSize);

  const adminPassword = `Adm10-${crypto.randomBytes(6).toString('hex')}`;
  const restrictedUserPass = `Usr10-${crypto.randomBytes(6).toString('hex')}`;

  // Unit verification on lib/media-files.js
  clearImageMetaCache();
  const parsedDims = readImageDimensionsSafe(heroPngPath);
  assert.deepStrictEqual(parsedDims, { width: 1280, height: 720, format: 'png' }, 'PNG header parser must read 1280x720 without loading image');
  const sanitizedExts = parseAllowedExtensions('.mp4, .pdf, .ps1, .env, .exe, .bin');
  assert.ok(sanitizedExts.has('.mp4') && sanitizedExts.has('.bin'), 'Allowed list keeps safe tokens');
  assert.ok(!sanitizedExts.has('.ps1') && !sanitizedExts.has('.env'), 'Hard-blocked extensions stripped');
  assert.strictEqual(serializeAllowedExtensions('.pdf,.ps1,.zip'), '.pdf,.zip', 'Serialized allowlist removes hard-blocked extensions');
  assert.strictEqual(evaluateDownloadPermission(blockedScriptPath, ['.ps1', '.pdf']).allowed, false, 'Hard-blocked extension always denied');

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
    const xhrHeaders = { 'X-Requested-With': 'XMLHttpRequest' };

    // Setup admin account
    const setupRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/admin/auth/setup',
      headers: xhrHeaders,
      body: { username: 'admin10', displayName: 'مدير المرحلة العاشرة', password: adminPassword }
    });
    assert.strictEqual(setupRes.status, 201, `Admin setup failed: ${setupRes.body}`);
    const adminCookie = extractCookiePair(setupRes.headers['set-cookie'], 'alkamel_admin_sid');
    assert.ok(adminCookie, 'Admin session cookie missing');
    const adminHeaders = { ...xhrHeaders, Cookie: adminCookie };

    // Create public Files & Images section pointing to filesRoot
    const secRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/admin/sections',
      headers: adminHeaders,
      body: {
        name: 'مركز الملفات والصور',
        icon: '📁',
        sectionType: 'files',
        contentMode: 'both',
        scanPaths: [filesRoot],
        allowDownloads: true,
        isVisible: true,
        sortOrder: 1
      }
    });
    assert.strictEqual(secRes.status, 201, `Section create failed: ${secRes.body}`);
    const publicSecId = secRes.json.section.id;

    // Create private section pointing to privateRoot
    const privSecRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/admin/sections',
      headers: adminHeaders,
      body: {
        name: 'قسم خاص محمي',
        icon: '🔒',
        sectionType: 'images',
        contentMode: 'both',
        scanPaths: [privateRoot],
        allowDownloads: true,
        isVisible: true,
        sortOrder: 2
      }
    });
    assert.strictEqual(privSecRes.status, 201, `Private section create failed: ${privSecRes.body}`);
    const privateSecId = privSecRes.json.section.id;

    // Create restricted user allowed ONLY to publicSecId (NOT privateSecId)
    const userRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/admin/users',
      headers: adminHeaders,
      body: {
        username: 'member10',
        displayName: 'قارئ محدود',
        password: restrictedUserPass,
        role: 'user',
        allowedSectionIds: [publicSecId]
      }
    });
    assert.strictEqual(userRes.status, 201, `User create failed: ${userRes.body}`);

    const userLogin = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/auth/login',
      headers: xhrHeaders,
      body: { username: 'member10', password: restrictedUserPass }
    });
    assert.strictEqual(userLogin.status, 200, `User login failed: ${userLogin.body}`);
    const userCookie = extractCookiePair(userLogin.headers['set-cookie'], 'alkamel_admin_sid');
    assert.ok(userCookie, 'User cookie missing');

    // Helper to create manual items bound to real files on disk
    async function createDiskItem(sectionId, title, itemType, fullPath) {
      const res = await httpRequest({
        port,
        method: 'POST',
        reqPath: '/api/admin/items',
        headers: adminHeaders,
        body: {
          sectionId,
          title,
          itemType,
          fullPath
        }
      });
      assert.strictEqual(res.status, 201, `Create item "${title}" failed: ${res.body}`);
      return res.json.item;
    }

    const heroImageItem = await createDiskItem(publicSecId, 'غلاف العدد العشرون', 'image', heroPngPath);
    const pdfItem = await createDiskItem(publicSecId, 'دليل المجلة PDF', 'file', samplePdfPath);
    const txtItem = await createDiskItem(publicSecId, 'ملاحظات التحرير', 'file', arabicTxtPath);
    const hugeLogItem = await createDiskItem(publicSecId, 'سجل الأحداث الكبير', 'file', hugeLogPath);
    const zipItem = await createDiskItem(publicSecId, 'حزمة ملفات مرفقة', 'file', archiveZipPath);
    const binItem = await createDiskItem(publicSecId, 'تحديث نظام BIN', 'file', customBinPath);
    const ps1Item = await createDiskItem(publicSecId, 'ملف نصي محظور PS1', 'file', blockedScriptPath);
    const largeVideoItem = await createDiskItem(publicSecId, 'فيلم تجريبي كبير 24MB', 'video', largeFilePath);
    const privateImageItem = await createDiskItem(privateSecId, 'صورة خاصة', 'image', privatePngPath);

    // Attempt creating items pointing to outside path & symlink escape -> MUST be strictly rejected with 403!
    const outsideAttempt = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/admin/items',
      headers: adminHeaders,
      body: {
        sectionId: publicSecId,
        title: 'ملف خارج المسار',
        itemType: 'file',
        fullPath: secretOutsidePath
      }
    });
    assert.strictEqual(outsideAttempt.status, 403, `Outside path item creation must be rejected 403, got ${outsideAttempt.status}`);

    const dbFileAttempt = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/admin/items',
      headers: adminHeaders,
      body: {
        sectionId: publicSecId,
        title: 'محاولة ربط قاعدة البيانات',
        itemType: 'file',
        fullPath: tmpDbPath
      }
    });
    assert.strictEqual(dbFileAttempt.status, 403, `Database file linking must be rejected 403, got ${dbFileAttempt.status}`);

    let outsideItemId = null;
    let symlinkItemId = null;
    if (symlinkCreated) {
      const symAttempt = await httpRequest({
        port,
        method: 'POST',
        reqPath: '/api/admin/items',
        headers: adminHeaders,
        body: {
          sectionId: publicSecId,
          title: 'رابط رمزي هارب',
          itemType: 'file',
          fullPath: symlinkEscapePath
        }
      });
      assert.strictEqual(symAttempt.status, 403, `Symlink escaping section root must be rejected 403, got ${symAttempt.status}`);

      // Also trigger disk auto-scan on filesRoot to verify the scanner ignores/blocks the escaping symlink too!
      const syncRes = await httpRequest({
        port,
        method: 'POST',
        reqPath: `/api/admin/sections/${publicSecId}/sync`,
        headers: adminHeaders
      });
      assert.strictEqual(syncRes.status, 200);
      const browseAfterSync = await httpRequest({
        port,
        reqPath: `/api/library/browse?sectionId=${publicSecId}&q=escape_link`
      });
      assert.strictEqual(browseAfterSync.status, 200);
      const leakedSym = (browseAfterSync.json.items || []).find((i) => String(i.title || '').includes('escape_link'));
      if (leakedSym) {
        symlinkItemId = leakedSym.id;
      }
    }

    // -------------------------------------------------------------------------
    // TEST 1, 2, 3, 12: Images (in-magazine display, mobile variant, full-size, caching + ETag + 304)
    // -------------------------------------------------------------------------
    const imgInfoRes = await httpRequest({
      port,
      reqPath: `/api/file/${heroImageItem.id}/info`,
      headers: { 'User-Agent': MOBILE_UA }
    });
    assert.strictEqual(imgInfoRes.status, 200, 'Image /info must succeed');
    assert.strictEqual(imgInfoRes.json.fileSize, heroPngBytes.length, 'Exact image byte size reported');
    assert.deepStrictEqual(imgInfoRes.json.imageDimensions, { width: 1280, height: 720, format: 'png' }, 'Image dimensions exposed');
    assert.ok(imgInfoRes.json.mobileImageUrl.includes('variant=mobile'), 'Mobile image URL provided');
    assert.ok(imgInfoRes.json.fullImageUrl.includes('variant=full'), 'Full-size image URL provided');
    assert.strictEqual(imgInfoRes.json.previewType, 'image');

    clearImageMetaCache();
    // First mobile request -> cache MISS, strong ETag, Cache-Control, X-Image-Dimensions
    const imgMobile1 = await httpRequest({
      port,
      reqPath: `/api/image/${heroImageItem.id}?variant=mobile`,
      headers: { 'User-Agent': MOBILE_UA }
    });
    assert.strictEqual(imgMobile1.status, 200);
    assert.strictEqual(imgMobile1.headers['x-image-variant'], 'mobile');
    assert.strictEqual(imgMobile1.headers['x-image-dimensions'], '1280x720');
    assert.strictEqual(imgMobile1.headers['x-image-cache'], 'MISS');
    assert.ok(imgMobile1.headers.etag && imgMobile1.headers.etag.startsWith('"'), 'Strong ETag required');
    assert.ok(imgMobile1.headers['last-modified'], 'Last-Modified header required');
    assert.ok(String(imgMobile1.headers['cache-control']).includes('max-age='), 'Cache-Control max-age required');
    assert.strictEqual(Buffer.compare(imgMobile1.raw, heroPngBytes), 0, 'Served image bytes match disk exactly');

    // Second request (desktop full-size) -> metadata cache HIT
    const imgFull = await httpRequest({
      port,
      reqPath: `/api/image/${heroImageItem.id}?variant=full`,
      headers: { 'User-Agent': DESKTOP_UA }
    });
    assert.strictEqual(imgFull.status, 200);
    assert.strictEqual(imgFull.headers['x-image-variant'], 'full');
    assert.strictEqual(imgFull.headers['x-image-cache'], 'HIT');
    assert.strictEqual(imgFull.headers.etag, imgMobile1.headers.etag);

    // Conditional request with If-None-Match -> 304 Not Modified with 0 bytes!
    const img304 = await httpRequest({
      port,
      reqPath: `/api/image/${heroImageItem.id}?variant=mobile`,
      headers: { 'User-Agent': MOBILE_UA, 'If-None-Match': imgMobile1.headers.etag }
    });
    assert.strictEqual(img304.status, 304, 'Matching ETag must return 304 Not Modified');
    assert.strictEqual(img304.headers['x-image-cache'], 'REVALIDATED-304');
    assert.strictEqual(img304.raw.length, 0, '304 response body must be empty');

    // -------------------------------------------------------------------------
    // TEST 4 & 5: File size BEFORE downloading (HEAD + /api/file/:id/info + section cards)
    // -------------------------------------------------------------------------
    const largeInfo = await httpRequest({
      port,
      reqPath: `/api/file/${largeVideoItem.id}/info`,
      headers: { 'User-Agent': MOBILE_UA }
    });
    assert.strictEqual(largeInfo.status, 200);
    assert.strictEqual(largeInfo.json.fileSize, largeFileSize, 'Exact 24 MB size returned before download');
    assert.strictEqual(largeInfo.json.supportsResume, true, 'Resume support advertised');
    assert.strictEqual(largeInfo.json.downloadAllowed, true, '.mp4 allowed by default');
    assert.ok(largeInfo.json.etag, 'ETag exposed for If-Range verification');

    const headDl = await httpRequest({
      port,
      method: 'HEAD',
      reqPath: `/download/item/${largeVideoItem.id}`,
      headers: { 'User-Agent': DESKTOP_UA }
    });
    assert.strictEqual(headDl.status, 200);
    assert.strictEqual(Number(headDl.headers['x-file-size']), largeFileSize);
    assert.strictEqual(Number(headDl.headers['content-length']), largeFileSize);
    assert.strictEqual(headDl.headers['accept-ranges'], 'bytes');
    assert.strictEqual(headDl.headers['x-supports-resume'], 'true');
    assert.strictEqual(headDl.raw.length, 0);

    // Verify public config exposes allowedDownloadExtensions
    const pubCfg = await httpRequest({ port, reqPath: '/api/public/config' });
    assert.strictEqual(pubCfg.status, 200);
    assert.ok(Array.isArray(pubCfg.json.allowedDownloadExtensions) && pubCfg.json.allowedDownloadExtensions.includes('.pdf'));

    // -------------------------------------------------------------------------
    // TEST 6 & 7: Mobile & Desktop Resumable Downloads (Interruption + Range + If-Range)
    // -------------------------------------------------------------------------
    const fileEtag = largeInfo.json.etag;

    // A) MOBILE CLIENT: starts download, drops connection mid-stream after ~3.5 MB, then resumes with Range + If-Range
    const mobileInterruptAt = 3 * 1024 * 1024 + 512 * 1024;
    const mobilePart1 = await downloadUntilBytesThenAbort({
      port,
      reqPath: `/download/item/${largeVideoItem.id}`,
      headers: { 'User-Agent': MOBILE_UA },
      stopAfterBytes: mobileInterruptAt
    });
    assert.strictEqual(mobilePart1.status, 200, 'Initial mobile download starts with 200');
    assert.strictEqual(mobilePart1.partial.length, mobileInterruptAt, 'Mobile captured exact partial bytes before interruption');

    // Mobile resumes from exact byte offset using Range + If-Range
    const mobilePart2 = await httpRequest({
      port,
      reqPath: `/api/download/${largeVideoItem.id}`,
      headers: {
        'User-Agent': MOBILE_UA,
        Range: `bytes=${mobileInterruptAt}-`,
        'If-Range': fileEtag
      }
    });
    assert.strictEqual(mobilePart2.status, 206, 'Resumed mobile download must return 206 Partial Content');
    assert.strictEqual(
      mobilePart2.headers['content-range'],
      `bytes ${mobileInterruptAt}-${largeFileSize - 1}/${largeFileSize}`,
      'Content-Range must match exact resumed byte range'
    );
    const mobileCombinedHash = crypto.createHash('sha256')
      .update(mobilePart1.partial)
      .update(mobilePart2.raw)
      .digest('hex');
    assert.strictEqual(mobileCombinedHash, largeFileSha256, 'Stitched mobile interrupted+resumed file must match disk SHA-256 bit-for-bit!');

    // B) DESKTOP CLIENT: 3-step pause/resume chunked download
    const chunkAEnd = 8 * 1024 * 1024 - 1;
    const chunkBEnd = 16 * 1024 * 1024 - 1;
    const desk1 = await httpRequest({
      port,
      reqPath: `/download/item/${largeVideoItem.id}`,
      headers: { 'User-Agent': DESKTOP_UA, Range: `bytes=0-${chunkAEnd}`, 'If-Range': fileEtag }
    });
    const desk2 = await httpRequest({
      port,
      reqPath: `/download/item/${largeVideoItem.id}`,
      headers: { 'User-Agent': DESKTOP_UA, Range: `bytes=${chunkAEnd + 1}-${chunkBEnd}`, 'If-Range': fileEtag }
    });
    const desk3 = await httpRequest({
      port,
      reqPath: `/download/item/${largeVideoItem.id}`,
      headers: { 'User-Agent': DESKTOP_UA, Range: `bytes=${chunkBEnd + 1}-`, 'If-Range': fileEtag }
    });
    assert.strictEqual(desk1.status, 206);
    assert.strictEqual(desk2.status, 206);
    assert.strictEqual(desk3.status, 206);
    const desktopCombinedHash = crypto.createHash('sha256')
      .update(desk1.raw)
      .update(desk2.raw)
      .update(desk3.raw)
      .digest('hex');
    assert.strictEqual(desktopCombinedHash, largeFileSha256, 'Desktop 3-part pause/resume must match disk SHA-256 bit-for-bit!');

    // C) Stale If-Range must safely fall back to 200 OK full file (prevents corrupt hybrid downloads)
    const staleIfRangeRes = await httpRequest({
      port,
      reqPath: `/download/item/${zipItem.id}`,
      headers: {
        'User-Agent': DESKTOP_UA,
        Range: 'bytes=100-500',
        'If-Range': '"stale-old-etag-value"'
      }
    });
    assert.strictEqual(staleIfRangeRes.status, 200, 'Stale If-Range must fall back to 200 full response');
    assert.strictEqual(staleIfRangeRes.raw.length, zipBytes.length, 'Stale If-Range returns full file bytes');

    // D) Invalid Range -> 416 Range Not Satisfiable
    const badRangeRes = await httpRequest({
      port,
      reqPath: `/download/item/${zipItem.id}`,
      headers: { 'User-Agent': MOBILE_UA, Range: 'bytes=999999999-' }
    });
    assert.strictEqual(badRangeRes.status, 416, 'Out-of-bounds range must return 416');

    // -------------------------------------------------------------------------
    // TEST 8: Allowed Download File Types + Admin Config + Hard-Blocked Extensions
    // -------------------------------------------------------------------------
    const binBlocked = await httpRequest({
      port,
      reqPath: `/download/item/${binItem.id}`,
      headers: { 'User-Agent': DESKTOP_UA }
    });
    assert.strictEqual(binBlocked.status, 403, '.bin not in default allowlist must return 403');
    assert.strictEqual(binBlocked.json.error, 'FILE_TYPE_NOT_ALLOWED');

    const ps1Blocked1 = await httpRequest({
      port,
      reqPath: `/download/item/${ps1Item.id}`,
      headers: { 'User-Agent': MOBILE_UA }
    });
    assert.strictEqual(ps1Blocked1.status, 403, 'Hard-blocked .ps1 must return 403');

    // Admin adds .bin (and tries to sneak .ps1 / .env — server MUST strip hard-blocked types)
    const currentAllowed = pubCfg.json.allowedDownloadExtensions.join(',');
    const updateSettingsRes = await httpRequest({
      port,
      method: 'PUT',
      reqPath: '/api/admin/settings',
      headers: adminHeaders,
      body: {
        allowed_download_extensions: `${currentAllowed},.bin,.ps1,.env,.exe`
      }
    });
    assert.strictEqual(updateSettingsRes.status, 200, `Admin settings update failed: ${updateSettingsRes.body}`);

    // Now .bin MUST succeed, while .ps1 MUST STILL be 403!
    const binAllowed = await httpRequest({
      port,
      reqPath: `/download/item/${binItem.id}`,
      headers: { 'User-Agent': MOBILE_UA }
    });
    assert.strictEqual(binAllowed.status, 200, '.bin must succeed after admin enables it');
    assert.strictEqual(Buffer.compare(binAllowed.raw, customBinBytes), 0);

    const ps1Blocked2 = await httpRequest({
      port,
      reqPath: `/download/item/${ps1Item.id}`,
      headers: { 'User-Agent': DESKTOP_UA }
    });
    assert.strictEqual(ps1Blocked2.status, 403, 'Hard-blocked .ps1 must stay 403 even if admin passes it');

    // -------------------------------------------------------------------------
    // TEST 9: Strict Path Confinement, Symlink Escape Blocking, Protected Files & RBAC
    // -------------------------------------------------------------------------
    if (outsideItemId) {
      const outsideDl = await httpRequest({ port, reqPath: `/download/item/${outsideItemId}` });
      assert.ok(outsideDl.status === 403 || outsideDl.status === 404, `Outside file must be blocked, got ${outsideDl.status}`);
      assert.ok(!outsideDl.body.includes('SECRET_OUTSIDE_DATA'), 'Outside file content must never leak');
    }

    if (symlinkItemId) {
      const symDl = await httpRequest({ port, reqPath: `/download/item/${symlinkItemId}` });
      assert.ok(symDl.status === 403 || symDl.status === 404, `Symlink escape must be blocked, got ${symDl.status}`);
      assert.ok(!symDl.body.includes('SECRET_OUTSIDE_DATA'), 'Symlink target outside roots must never leak');

      const symPreview = await httpRequest({ port, reqPath: `/api/file/${symlinkItemId}/preview` });
      assert.ok(symPreview.status === 403 || symPreview.status === 404, 'Symlink preview must be blocked');
    }

    // Traversal URL probes against server files
    const trav1 = await httpRequest({ port, reqPath: '/..%2f..%2fpackage.json' });
    assert.ok(trav1.status === 400 || trav1.status === 403 || trav1.status === 404, `Traversal blocked: ${trav1.status}`);
    assert.ok(!trav1.body.includes('"majalat-alkamel-server"'), 'package.json must never be leaked');

    const trav2 = await httpRequest({ port, reqPath: '/config/server.config.json' });
    assert.ok(trav2.status === 403 || trav2.status === 404, `Config file blocked: ${trav2.status}`);

    // RBAC: restricted user (member10) trying private section endpoints -> ALL 403!
    const privEndpoints = [
      `/api/image/${privateImageItem.id}?variant=mobile`,
      `/api/item-poster/${privateImageItem.id}`,
      `/api/file/${privateImageItem.id}/info`,
      `/api/file/${privateImageItem.id}/preview`,
      `/download/item/${privateImageItem.id}`,
      `/media/item/${privateImageItem.id}`
    ];
    for (const ep of privEndpoints) {
      const r = await httpRequest({
        port,
        reqPath: ep,
        headers: { Cookie: userCookie, 'User-Agent': MOBILE_UA }
      });
      assert.strictEqual(r.status, 403, `Restricted user must get 403 on ${ep}, got ${r.status}`);
    }

    // Restricted user CAN access allowed public section image and gets private Cache-Control
    const allowedUserImg = await httpRequest({
      port,
      reqPath: `/api/image/${heroImageItem.id}?variant=mobile`,
      headers: { Cookie: userCookie, 'User-Agent': MOBILE_UA }
    });
    assert.strictEqual(allowedUserImg.status, 200);
    assert.ok(String(allowedUserImg.headers['cache-control']).includes('private'), 'Restricted user images must use private Cache-Control');

    // -------------------------------------------------------------------------
    // TEST 10: Inline Previews (Text UTF-8, Capped 128KB Large Log, PDF, Image, Unsupported ZIP)
    // -------------------------------------------------------------------------
    const txtPreview = await httpRequest({ port, reqPath: `/api/file/${txtItem.id}/preview` });
    assert.strictEqual(txtPreview.status, 200);
    assert.strictEqual(txtPreview.json.previewType, 'text');
    assert.strictEqual(txtPreview.json.truncated, false);
    assert.ok(txtPreview.json.text.includes('المرحلة العاشرة'), 'Arabic UTF-8 text preview intact');

    const hugeLogPreview = await httpRequest({ port, reqPath: `/api/file/${hugeLogItem.id}/preview` });
    assert.strictEqual(hugeLogPreview.status, 200);
    assert.strictEqual(hugeLogPreview.json.previewType, 'text');
    assert.strictEqual(hugeLogPreview.json.truncated, true, 'Large log preview must be truncated');
    assert.strictEqual(hugeLogPreview.json.previewBytes, 131072, 'Text preview strictly capped at 128 KB');
    assert.strictEqual(hugeLogPreview.json.totalBytes, hugeLogBuf.length);

    const pdfPreview = await httpRequest({ port, reqPath: `/api/file/${pdfItem.id}/preview` });
    assert.strictEqual(pdfPreview.status, 200);
    assert.strictEqual(pdfPreview.json.previewType, 'pdf');
    assert.strictEqual(pdfPreview.json.embedUrl, `/media/item/${pdfItem.id}`);

    const pdfInline = await httpRequest({ port, reqPath: `/media/item/${pdfItem.id}` });
    assert.strictEqual(pdfInline.status, 200);
    assert.ok(String(pdfInline.headers['content-disposition']).startsWith('inline'), 'PDF served inline for preview');
    assert.strictEqual(Buffer.compare(pdfInline.raw, pdfContent), 0);

    const zipPreview = await httpRequest({ port, reqPath: `/api/file/${zipItem.id}/preview` });
    assert.strictEqual(zipPreview.status, 200);
    assert.strictEqual(zipPreview.json.previewType, 'none');
    assert.strictEqual(zipPreview.json.previewSupported, false);
    assert.strictEqual(zipPreview.json.fileSize, zipBytes.length);

    // -------------------------------------------------------------------------
    // TEST 11: Large-File Streaming Memory Safety (4 parallel 24MB streams = 96MB total)
    // -------------------------------------------------------------------------
    const memBefore = process.memoryUsage();
    const parallelStreams = await Promise.all([
      streamAndHash({ port, reqPath: `/download/item/${largeVideoItem.id}`, headers: { 'User-Agent': MOBILE_UA } }),
      streamAndHash({ port, reqPath: `/download/item/${largeVideoItem.id}`, headers: { 'User-Agent': MOBILE_UA } }),
      streamAndHash({ port, reqPath: `/download/item/${largeVideoItem.id}`, headers: { 'User-Agent': DESKTOP_UA } }),
      streamAndHash({ port, reqPath: `/download/item/${largeVideoItem.id}`, headers: { 'User-Agent': DESKTOP_UA } })
    ]);
    const memAfter = process.memoryUsage();

    for (const s of parallelStreams) {
      assert.strictEqual(s.status, 200);
      assert.strictEqual(s.bytes, largeFileSize);
      assert.strictEqual(s.sha256, largeFileSha256, 'Every concurrent stream must match SHA-256');
    }

    const heapDeltaMB = (memAfter.heapUsed - memBefore.heapUsed) / (1024 * 1024);
    const rssDeltaMB = (memAfter.rss - memBefore.rss) / (1024 * 1024);
    assert.ok(heapDeltaMB < 40, `Heap grew too much during 96MB concurrent streaming: ${heapDeltaMB.toFixed(1)} MB`);
    assert.ok(rssDeltaMB < 64, `RSS grew too much during 96MB concurrent streaming: ${rssDeltaMB.toFixed(1)} MB`);

    console.log(
      `[phase10-files-downloads-test] ALL PASS (images+mobile+fullsize+304-cache, 24MB mobile/desktop pause+interrupt+resume SHA256 exact, allowlist+hardblock, symlink+RBAC isolation, capped 128KB text/PDF previews, 4x24MB concurrent streaming heapDelta=${heapDeltaMB.toFixed(1)}MB)`
    );
  } finally {
    if (instance && typeof instance.close === 'function') {
      await instance.close();
    }
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch (_e) {}
  }
}

runPhase10Tests().catch((err) => {
  console.error('[phase10-files-downloads-test] FAIL:', err && err.stack ? err.stack : err);
  process.exit(1);
});
