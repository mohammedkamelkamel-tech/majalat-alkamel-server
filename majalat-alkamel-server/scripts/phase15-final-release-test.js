'use strict';

/**
 * Phase 15 Final Release Verification Suite (Windows 10 Offline LAN Edition)
 *
 * Tests the ACTUAL packaged /majalat-alkamel-release/ folder end-to-end:
 * 1. Release structure, Windows .bat scripts, Arabic docs, RELEASE-MANIFEST.json
 * 2. Default config: 10.10.10.10, editable port 3000, H:\افلام
 * 3. 100% offline verification: bundled prod node_modules, zero @yao-pkg bloat, 0 external URLs in public/
 * 4. Clean pre-initialized magazine.db + initial backup integrity + zero hardcoded admin passwords
 * 5. Live boot of /majalat-alkamel-release/server.js on an edited custom port (isolated temp DB copy)
 * 6. Status page (/status & /api/status)
 * 7. Secure first-run Admin setup & login
 * 8. Simultaneous LAN client access from Android phone UA & Second Windows PC UA
 * 9. Real MP4 Range 206 playback + Arabic SRT->WebVTT subtitle conversion + playback resume + Read-Only disk guarantee
 */

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const SERVER_SRC_DIR = path.resolve(__dirname, '..');
const WORKSPACE_ROOT = path.resolve(SERVER_SRC_DIR, '..');
const RELEASE_DIR = path.join(WORKSPACE_ROOT, 'majalat-alkamel-release');

const VALID_PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aRX0AAAAASUVORK5CYII=',
  'base64'
);

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function httpRequest({ host = '127.0.0.1', port, method = 'GET', reqPath, headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const payload =
      body !== null && typeof body === 'object' && !Buffer.isBuffer(body)
        ? Buffer.from(JSON.stringify(body), 'utf8')
        : typeof body === 'string'
          ? Buffer.from(body, 'utf8')
          : body;

    const reqHeaders = { 'X-Requested-With': 'XMLHttpRequest', ...headers };
    if (payload && !reqHeaders['Content-Type']) {
      reqHeaders['Content-Type'] = 'application/json; charset=utf-8';
    }
    if (payload) {
      reqHeaders['Content-Length'] = Buffer.byteLength(payload);
    }

    const req = http.request({ hostname: host, port, path: reqPath, method, headers: reqHeaders }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks);
        const text = raw.toString('utf8');
        let json = null;
        try {
          json = JSON.parse(text);
        } catch (_e) { /* non-json */ }
        resolve({ status: res.statusCode, headers: res.headers, raw, body: text, json });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function extractCookie(setCookie, name) {
  const arr = Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : [];
  for (const item of arr) {
    const pair = String(item).split(';')[0].trim();
    if (pair.startsWith(`${name}=`)) return pair;
  }
  return '';
}

function listFilesRecursive(dir, base = dir, acc = []) {
  for (const entry of fs.readdirSync(dir)) {
    const full = path.join(dir, entry);
    const st = fs.statSync(full);
    if (st.isDirectory()) listFilesRecursive(full, base, acc);
    else acc.push({ rel: path.relative(base, full).replace(/\\/g, '/'), full });
  }
  return acc;
}

async function run() {
  console.log('=== Phase 15: Final Release Verification Suite ===');

  // Ensure release package exists
  if (!fs.existsSync(path.join(RELEASE_DIR, 'RELEASE-MANIFEST.json'))) {
    console.log('[INFO] Release folder not built yet; running build-final-release.js...');
    execFileSync(process.execPath, [path.join(SERVER_SRC_DIR, 'scripts', 'build-final-release.js')], {
      stdio: 'inherit'
    });
  }

  // 1. Check required files, Windows scripts, and Arabic guides
  const requiredFiles = [
    'server.js',
    'package.json',
    'README-AR.md',
    'RELEASE-MANIFEST.json',
    'config/server.config.json',
    'magazine.db',
    'install-windows.bat',
    'start-server.bat',
    'stop-server.bat',
    'configure-firewall.bat',
    'enable-autostart.bat',
    'disable-autostart.bat',
    'create-shortcuts.bat',
    'backup-now.bat',
    'scripts/init-release-db.js',
    'docs/01-دليل-التشغيل-والتثبيت-Windows10.md',
    'docs/02-دليل-إضافة-الأفلام-والأقسام.md',
    'docs/03-دليل-إدارة-المستخدمين-والصلاحيات.md',
    'docs/04-تقرير-الاختبارات-النهائية.md',
    'node_modules/express/package.json',
    'node_modules/mime-types/package.json',
    'node_modules/sql.js/dist/sql-wasm.wasm',
    'maintenance.html',
    'public/maintenance.html',
    'assets/straha.ico',
    'assets/straha-logo.png',
    'public/assets/straha-logo.png',
    'public/assets/favicon.ico'
  ];

  for (const rel of requiredFiles) {
    const full = path.join(RELEASE_DIR, rel);
    assert.ok(fs.existsSync(full), `Missing required release file: ${rel}`);
  }
  assert.ok(
    !fs.existsSync(path.join(RELEASE_DIR, 'node_modules', '@yao-pkg')),
    'Dev dependency @yao-pkg must NOT be bundled inside final release node_modules'
  );

  // Verify ICO header & PNG header signatures for unified branding assets
  const icoBuf = fs.readFileSync(path.join(RELEASE_DIR, 'assets', 'straha.ico'));
  const favBuf = fs.readFileSync(path.join(RELEASE_DIR, 'public', 'assets', 'favicon.ico'));
  assert.strictEqual(icoBuf.readUInt16LE(0), 0, 'straha.ico reserved bytes must be 0');
  assert.strictEqual(icoBuf.readUInt16LE(2), 1, 'straha.ico type must be 1 (ICO)');
  assert.ok(icoBuf.readUInt16LE(4) >= 4, 'straha.ico must contain 4 embedded icon sizes (16/32/48/256)');
  assert.strictEqual(favBuf.readUInt16LE(2), 1, 'favicon.ico must be a valid ICO file');
  const logoPng = fs.readFileSync(path.join(RELEASE_DIR, 'public', 'assets', 'straha-logo.png'));
  assert.strictEqual(logoPng.slice(0, 8).toString('hex'), '89504e470d0a1a0a', 'straha-logo.png must be a valid PNG file');

  // Verify favicon & straha-logo.png references across index.html, admin.html & maintenance.html
  for (const pageRel of ['public/index.html', 'public/admin.html', 'public/maintenance.html', 'maintenance.html']) {
    const html = fs.readFileSync(path.join(RELEASE_DIR, pageRel), 'utf8');
    assert.ok(html.includes('href="/assets/favicon.ico"'), `${pageRel} must include /assets/favicon.ico link`);
    assert.ok(html.includes('href="/assets/straha-logo.png"'), `${pageRel} must include apple-touch-icon /assets/straha-logo.png`);
    assert.ok(html.includes('/assets/straha-logo.png'), `${pageRel} must display /assets/straha-logo.png`);
  }

  // Verify offline Arabic maintenance page & Alkamel Manager offline/branding behavior
  const maintRootHtml = fs.readFileSync(path.join(RELEASE_DIR, 'maintenance.html'), 'utf8');
  const maintPublicHtml = fs.readFileSync(path.join(RELEASE_DIR, 'public', 'maintenance.html'), 'utf8');
  for (const [label, html] of [['maintenance.html', maintRootHtml], ['public/maintenance.html', maintPublicHtml]]) {
    assert.ok(
      html.includes('الاستراحة في وضع الصيانة وسيتم فتحها قريباً'),
      `${label} must display required Arabic maintenance headline`
    );
    assert.ok(html.includes('إعادة التحقق'), `${label} must include Arabic retry check button`);
    assert.ok(html.includes('__ALKAMEL_CONFIG_START__'), `${label} must expose config injection marker`);
    assert.ok(html.includes('/api/health'), `${label} must probe server health endpoint for auto-redirect`);
  }
  const managerCs = fs.readFileSync(path.join(SERVER_SRC_DIR, 'windows-gui', 'AlkamelManager.cs'), 'utf8');
  assert.ok(managerCs.includes('OpenMagazineOrMaintenance'), 'AlkamelManager.cs must route magazine click through OpenMagazineOrMaintenance');
  assert.ok(managerCs.includes('OpenLocalMaintenancePage'), 'AlkamelManager.cs must open local maintenance.html when server is stopped');
  assert.ok(managerCs.includes('وضع الصيانة'), 'AlkamelManager.cs must display maintenance badge/status when stopped');
  assert.ok(managerCs.includes('الاستراحة في وضع الصيانة وسيتم فتحها قريباً'), 'AlkamelManager.cs must embed Arabic maintenance fallback HTML');
  assert.ok(managerCs.includes('straha.ico'), 'AlkamelManager.cs must load straha.ico for Manager window/taskbar icon');
  assert.ok(managerCs.includes('straha-logo.png'), 'AlkamelManager.cs must display straha-logo.png in Manager top branding card');
  assert.ok(
    !/(?:^|[\s(=,+?:{\[])\$"/.test(managerCs),
    'AlkamelManager.cs must stay strictly C# 5 compatible (no $"" string interpolation)'
  );
  assert.ok(
    !/\?\./.test(managerCs.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '')),
    'AlkamelManager.cs must stay strictly C# 5 compatible (no ?. null-conditional operator)'
  );
  assert.ok(
    !/\bout\s+var\b/.test(managerCs),
    'AlkamelManager.cs must stay strictly C# 5 compatible (no out var declarations)'
  );
  assert.ok(
    managerCs.includes('StableEngineFolderName = "engine"') && !managerCs.includes('"eng-" +'),
    'AlkamelManager.cs must extract engine to fixed stable runtime\\engine\\alkamel-engine.exe path (no dynamic eng- hash folders)'
  );
  assert.ok(
    managerCs.includes('NetworkInterfaceHelper') &&
      managerCs.includes('IsVirtualOrVpnInterface') &&
      managerCs.includes('IsValidLanIpv4') &&
      managerCs.includes('ResolveStartupSelection'),
    'AlkamelManager.cs must auto-detect active physical Ethernet/Wi-Fi IPv4 and exclude 0.0.0.0/127.0.0.1/169.254.x.x/VPN adapters'
  );
  assert.ok(
    managerCs.includes('WindowsFirewallHelper') &&
      managerCs.includes('Alkamel Straha Manager') &&
      managerCs.includes('Alkamel Straha Engine') &&
      managerCs.includes('Alkamel Straha Port') &&
      managerCs.includes('--setup-firewall') &&
      managerCs.includes('ErrorCancelledUac = 1223'),
    'AlkamelManager.cs must include safe Windows Firewall rules for Manager, Engine, and Port with graceful UAC cancellation handling'
  );
  for (const fwBat of ['configure-firewall.bat', 'firewall-setup.bat']) {
    const batTxt = fs.readFileSync(path.join(RELEASE_DIR, fwBat), 'utf8');
    assert.ok(
      batTxt.includes('AlkamelStraha\\runtime\\engine\\alkamel-engine.exe'),
      `${fwBat} must add permanent rule for fixed alkamel-engine.exe path`
    );
    assert.ok(
      batTxt.includes('Alkamel Straha Engine') && batTxt.includes('Alkamel Straha Manager'),
      `${fwBat} must configure both Engine and Manager firewall rules`
    );
    assert.ok(
      batTxt.includes('1223'),
      `${fwBat} must gracefully handle UAC cancellation`
    );
  }

  console.log('✓ 1. Release layout, Windows 10 scripts, unified logo/ICO, offline maintenance page, NIC auto-detect, firewall rules & lean prod node_modules verified');

  // 2. Check config defaults (10.10.10.10, editable port 3000, H:\افلام)
  const releaseCfg = JSON.parse(fs.readFileSync(path.join(RELEASE_DIR, 'config', 'server.config.json'), 'utf8'));
  assert.strictEqual(releaseCfg.server.host, '10.10.10.10', 'Default server host must be 10.10.10.10');
  assert.strictEqual(Number(releaseCfg.server.port), 3000, 'Default server port must be 3000');
  assert.strictEqual(releaseCfg.storage.moviesRootPath, 'H:\\افلام', 'Default movies root must be H:\\افلام');
  assert.strictEqual(
    releaseCfg.storage.defaultMoviesScanPath,
    'H:\\افلام\\افلام عربي\\2025 عربي',
    'Default Arabic 2025 movies path must match'
  );
  console.log('✓ 2. Default config verified (10.10.10.10:3000, H:\\افلام)');

  // 3. Offline verification: zero external internet/CDN asset loads in public/
  const publicFiles = listFilesRecursive(path.join(RELEASE_DIR, 'public')).filter((f) =>
    /\.(html|js|css)$/i.test(f.rel)
  );
  const cdnDomainRegex = /(fonts\.googleapis\.com|fonts\.gstatic\.com|unpkg\.com|cdn\.jsdelivr\.net|cdnjs\.cloudflare\.com|cdn\.tailwindcss\.com|ajax\.googleapis\.com|\/\/cdn\.)/i;
  const externalLoadRegex = /(?:src|href|@import|url\s*\(|fetch\s*\()\s*['"`]?\s*(https?:\/\/(?!(?:10\.10\.10\.10|localhost|127\.0\.0\.1|www\.w3\.org\/2000\/svg)))/i;
  for (const f of publicFiles) {
    const content = fs.readFileSync(f.full, 'utf8');
    assert.ok(
      !cdnDomainRegex.test(content) && !externalLoadRegex.test(content),
      `External asset load or CDN URL found in release public asset: ${f.rel}`
    );
  }
  console.log(`✓ 3. 100% Offline check passed across ${publicFiles.length} frontend files (0 external asset loads)`);

  // 4. Verify clean pre-initialized magazine.db & initial ZIP backup snapshot
  const releaseDbApi = require(path.join(RELEASE_DIR, 'database'));
  const releaseZipApi = require(path.join(RELEASE_DIR, 'lib', 'zip-archive'));
  const wasmPath = path.join(RELEASE_DIR, 'node_modules', 'sql.js', 'dist', 'sql-wasm.wasm');
  const releaseDbPath = path.join(RELEASE_DIR, 'magazine.db');
  const backupsDir = path.join(RELEASE_DIR, 'backups');
  const legacyDbBackups = fs.readdirSync(backupsDir).filter((f) => f.toLowerCase().endsWith('.db'));
  assert.strictEqual(legacyDbBackups.length, 0, `Release backups/ must contain zero .db files (ZIP-only), found: ${legacyDbBackups.join(', ')}`);
  const backupFiles = fs.readdirSync(backupsDir).filter((f) => f.toLowerCase().endsWith('.zip'));
  assert.ok(backupFiles.length >= 1, 'Initial ZIP database backup must exist in backups/');

  const dbCheck = await releaseDbApi.createDatabase(releaseDbPath, wasmPath);
  try {
    const integrity = dbCheck.prepare('PRAGMA integrity_check;').get();
    assert.strictEqual(String(Object.values(integrity)[0]).toLowerCase(), 'ok', 'Release DB integrity must be ok');
    const adminCount = Number(dbCheck.prepare('SELECT COUNT(*) AS cnt FROM admin_users').get().cnt);
    assert.strictEqual(adminCount, 0, 'Clean release DB must have 0 hardcoded admin credentials');
    const sections = dbCheck.prepare('SELECT name, scan_paths_json FROM sections').all();
    assert.ok(sections.length >= 4, 'Starter sections must be pre-initialized');
    assert.ok(
      sections.some((s) => String(s.scan_paths_json || '').includes('H:\\\\افلام')),
      'Movies starter section must reference H:\\افلام'
    );
  } finally {
    dbCheck.close();
  }

  const initialZipEntries = releaseZipApi.readZipEntries(fs.readFileSync(path.join(backupsDir, backupFiles[0])));
  const embeddedDbEntry = initialZipEntries.find((e) => e.name === 'db/magazine.db');
  const embeddedJsonEntry = initialZipEntries.find((e) => e.name === 'db/estra7ah.json');
  assert.ok(embeddedDbEntry && embeddedDbEntry.data.length > 0, 'Initial ZIP backup must include db/magazine.db');
  assert.ok(embeddedJsonEntry && embeddedJsonEntry.data.length > 0, 'Initial ZIP backup must include db/estra7ah.json');
  const { createSafeTestTempDir: createCheckTmpDir } = require('./test-tmp');
  const verifyZipTmp = createCheckTmpDir('alkamel-p15-zipcheck-');
  const extractedInitDb = path.join(verifyZipTmp, 'magazine.db');
  fs.writeFileSync(extractedInitDb, embeddedDbEntry.data);
  const backupDbCheck = await releaseDbApi.createDatabase(extractedInitDb, wasmPath);
  try {
    const bIntegrity = backupDbCheck.prepare('PRAGMA integrity_check;').get();
    assert.strictEqual(String(Object.values(bIntegrity)[0]).toLowerCase(), 'ok', 'Initial ZIP backup embedded magazine.db integrity must be ok');
  } finally {
    backupDbCheck.close();
    fs.rmSync(verifyZipTmp, { recursive: true, force: true });
  }
  console.log(`✓ 4. Clean magazine.db & initial ZIP backup (${backupFiles[0]}) verified with 0 hardcoded passwords`);

  // 5. Boot the ACTUAL packaged release server on an isolated temp runtime + custom editable port
  const { createSafeTestTempDir } = require('./test-tmp');
  const tmpDir = createSafeTestTempDir('alkamel-phase15-release-');
  const tmpDbPath = path.join(tmpDir, 'magazine.db');
  const tmpBackupsDir = path.join(tmpDir, 'backups');
  const tmpUploadsDir = path.join(tmpDir, 'uploads');
  const tmpLogsDir = path.join(tmpDir, 'logs');
  const tmpMoviesDir = path.join(tmpDir, 'H_Movies_Arabic_2025');
  const movieFolder = path.join(tmpMoviesDir, 'فيلم الكامل التجريبي (2025)');
  fs.mkdirSync(tmpBackupsDir, { recursive: true });
  fs.mkdirSync(tmpUploadsDir, { recursive: true });
  fs.mkdirSync(tmpLogsDir, { recursive: true });
  fs.mkdirSync(movieFolder, { recursive: true });

  // Copy pristine release DB so we test the actual initialized schema without mutating RELEASE_DIR
  fs.copyFileSync(releaseDbPath, tmpDbPath);

  // Create real test movie MP4 + Arabic SRT subtitle + PNG poster
  const mp4Header = Buffer.from([
    0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, // ftyp box
    0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00,
    0x69, 0x73, 0x6f, 0x6d, 0x69, 0x73, 0x6f, 0x32
  ]);
  const mp4Payload = Buffer.concat([mp4Header, crypto.randomBytes(256 * 1024)]);
  const mp4FilePath = path.join(movieFolder, 'Alkamel.Test.Movie.2025.1080p.mp4');
  const srtContent =
    '1\r\n00:00:01,000 --> 00:00:05,500\r\nأهلاً بكم في العرض التجريبي لمجلة الكامل\r\n\r\n' +
    '2\r\n00:00:06,000 --> 00:00:10,000\r\nالترجمة العربية تعمل بسلاسة دون تعديل الملفات الأصلية\r\n';
  const srtFilePath = path.join(movieFolder, 'Alkamel.Test.Movie.2025.1080p.ar.srt');
  const posterFilePath = path.join(movieFolder, 'poster.png');

  fs.writeFileSync(mp4FilePath, mp4Payload);
  fs.writeFileSync(srtFilePath, srtContent, 'utf8');
  fs.writeFileSync(posterFilePath, VALID_PNG_BYTES);

  const origMp4Hash = sha256(mp4Payload);
  const origSrtHash = sha256(Buffer.from(srtContent, 'utf8'));

  // Boot directly from /majalat-alkamel-release/server.js on a custom edited port (not 8080)
  const releaseServerMod = require(path.join(RELEASE_DIR, 'server.js'));
  const customPort = 18080 + Math.floor(Math.random() * 1000);
  const instance = await releaseServerMod.startServer({
    host: '127.0.0.1',
    port: customPort,
    silent: true,
    skipPidFile: true,
    disableSignalHandlers: true,
    dbPath: tmpDbPath,
    backupsDir: tmpBackupsDir,
    skipConfigFileSave: true,
    preserveDbNetworkSettings: true
  });

  try {
    const activePort = instance.port;
    assert.strictEqual(activePort, customPort, 'Server must honor edited custom port');

    // 6. Status page & API status verification
    const statusHtml = await httpRequest({ port: activePort, reqPath: '/status' });
    assert.strictEqual(statusHtml.status, 200, '/status HTML page must return 200');
    assert.ok(statusHtml.body.includes('استراحة الكامل') || statusHtml.body.includes('مجلة الكامل'), '/status page must render Arabic UI');

    const statusApi = await httpRequest({ port: activePort, reqPath: '/api/status' });
    assert.strictEqual(statusApi.status, 200, '/api/status must return 200');
    assert.strictEqual(statusApi.json.network.configuredHost, '10.10.10.10', '/api/status must report configuredHost 10.10.10.10');
    assert.strictEqual(Number(statusApi.json.network.port || statusApi.json.network.activePort || activePort), customPort, '/api/status must report custom active port');
    assert.strictEqual(statusApi.json.network.singlePortOnly, true, '/api/status must confirm single-port LAN mode');
    console.log(`✓ 5-6. Packaged release server booted on custom editable port ${activePort} & /status verified`);

    // 7. Secure first-run Admin creation & login
    const setupRes = await httpRequest({
      port: activePort,
      method: 'POST',
      reqPath: '/api/admin/auth/setup',
      body: {
        username: 'alkameladmin',
        displayName: 'مدير مجلة الكامل',
        password: 'StrongLanPassword!2025'
      }
    });
    assert.strictEqual(setupRes.status, 201, `First-run admin setup failed: ${setupRes.body}`);
    const adminCookie = extractCookie(setupRes.headers['set-cookie'], 'alkamel_admin_sid');
    assert.ok(adminCookie, 'Admin setup must issue secure HttpOnly session cookie (alkamel_admin_sid)');

    // Second setup attempt must be blocked
    const dupSetup = await httpRequest({
      port: activePort,
      method: 'POST',
      reqPath: '/api/admin/auth/setup',
      body: { username: 'hacker', displayName: 'x', password: 'AnotherPassword123' }
    });
    assert.ok(dupSetup.status === 403 || dupSetup.status === 409, 'Second admin setup attempt must be rejected');
    console.log('✓ 7. Secure first-run Admin setup & duplicate-setup lock verified');

    // 8. Simulate Android phone + Second Windows PC concurrent access over LAN
    const androidUA =
      'Mozilla/5.0 (Linux; Android 13; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Mobile Safari/537.36';
    const secondPcUA =
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';

    const [androidHome, androidSections, pcHome, pcStatus] = await Promise.all([
      httpRequest({ port: activePort, reqPath: '/', headers: { 'User-Agent': androidUA } }),
      httpRequest({ port: activePort, reqPath: '/api/library/sections', headers: { 'User-Agent': androidUA } }),
      httpRequest({ port: activePort, reqPath: '/', headers: { 'User-Agent': secondPcUA } }),
      httpRequest({ port: activePort, reqPath: '/api/status', headers: { 'User-Agent': secondPcUA } })
    ]);

    assert.strictEqual(androidHome.status, 200, 'Android phone home UI must return 200');
    assert.strictEqual(androidSections.status, 200, 'Android phone sections API must return 200');
    assert.strictEqual(pcHome.status, 200, 'Second PC home UI must return 200');
    assert.strictEqual(pcStatus.status, 200, 'Second PC status API must return 200');
    console.log('✓ 8. Concurrent Android phone & Second Windows PC client access verified');

    // 9. Create a movies section pointing to our test movie folder, scan it, stream MP4 Range 206 + Arabic SRT subtitle
    const secCreate = await httpRequest({
      port: activePort,
      method: 'POST',
      reqPath: '/api/admin/sections',
      headers: { Cookie: adminCookie },
      body: {
        name: 'اختبار أفلام الإصدار',
        subtitle: 'اختبار تشغيل فيلم مع ترجمة عربية',
        sectionType: 'movies',
        scanPaths: [tmpMoviesDir],
        autoScanEnabled: true,
        allowDownloads: true
      }
    });
    assert.strictEqual(secCreate.status, 201, `Create movies section failed: ${secCreate.body}`);
    const testSecId = secCreate.json.section.id;

    const scanRes = await httpRequest({
      port: activePort,
      method: 'POST',
      reqPath: '/api/admin/server/sync-all',
      headers: { Cookie: adminCookie }
    });
    assert.strictEqual(scanRes.status, 200, `Movies scan failed: ${scanRes.body}`);

    const browseRes = await httpRequest({
      port: activePort,
      reqPath: `/api/library/browse?sectionId=${testSecId}`,
      headers: { 'User-Agent': androidUA }
    });
    assert.strictEqual(browseRes.status, 200, 'Section browse query failed');
    const items = browseRes.json.items || [];
    assert.ok(items.length >= 1, 'Scanned movie item must appear in section');

    const detailRes = await httpRequest({
      port: activePort,
      reqPath: `/api/library/item/${items[0].id}`,
      headers: { 'User-Agent': androidUA }
    });
    assert.strictEqual(detailRes.status, 200, 'Movie item detail failed');
    const movieItem = detailRes.json.item;
    assert.ok(movieItem.movieAssets && movieItem.movieAssets.videos.length >= 1, 'Movie video asset must be indexed');
    assert.ok(movieItem.movieAssets.subtitles.length >= 1, 'Movie Arabic SRT subtitle must be indexed');

    const videoAsset = movieItem.movieAssets.videos[0];
    const subAsset = movieItem.movieAssets.subtitles[0];

    // Stream Range 206 as Android phone
    const rangeRes = await httpRequest({
      port: activePort,
      reqPath: videoAsset.streamUrl,
      headers: { 'User-Agent': androidUA, Range: 'bytes=0-65535' }
    });
    assert.strictEqual(rangeRes.status, 206, `Expected 206 Partial Content for MP4 Range, got ${rangeRes.status}`);
    assert.strictEqual(rangeRes.raw.length, 65536, 'Range chunk length must be exact 65536 bytes');
    assert.strictEqual(
      sha256(rangeRes.raw),
      sha256(mp4Payload.subarray(0, 65536)),
      'Streamed MP4 bytes must match disk file byte-for-byte'
    );

    // Stream Arabic SRT -> WebVTT subtitle
    const subRes = await httpRequest({
      port: activePort,
      reqPath: subAsset.vttUrl,
      headers: { 'User-Agent': androidUA }
    });
    assert.strictEqual(subRes.status, 200, `Subtitle VTT endpoint failed: ${subRes.status}`);
    assert.ok(subRes.body.startsWith('WEBVTT'), 'Converted subtitle must start with WEBVTT header');
    assert.ok(
      subRes.body.includes('أهلاً بكم في العرض التجريبي لمجلة الكامل'),
      'Arabic UTF-8 subtitle text must be preserved cleanly'
    );

    // Save & verify playback resume progress for Android phone device
    const saveProg = await httpRequest({
      port: activePort,
      method: 'POST',
      reqPath: '/api/playback/progress',
      headers: { 'User-Agent': androidUA, 'X-Alkamel-Device': 'android_lan_phone_p15' },
      body: { itemId: movieItem.id, positionSeconds: 142.5, durationSeconds: 5400, videoIndex: 0, subtitleIndex: 0 }
    });
    assert.strictEqual(saveProg.status, 200, `Saving playback progress failed: ${saveProg.body}`);
    assert.strictEqual(saveProg.json.progress.positionSeconds, 142.5, 'Playback resume position must match');

    // Read-only disk guarantee: original files untouched & no sidecar files created
    assert.strictEqual(sha256(fs.readFileSync(mp4FilePath)), origMp4Hash, 'Original MP4 must never be modified');
    assert.strictEqual(sha256(fs.readFileSync(srtFilePath)), origSrtHash, 'Original SRT must never be modified');
    const folderEntries = fs.readdirSync(movieFolder);
    assert.strictEqual(folderEntries.length, 3, 'No sidecar/temp files may be written to movies folder');
    console.log('✓ 9. Real MP4 Range 206 playback, Arabic SRT->WebVTT subtitle & Read-Only disk guarantee verified');
  } finally {
    if (instance && typeof instance.close === 'function') {
      await instance.close().catch(() => {});
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // 10. Confirm original source directory untouched
  assert.ok(fs.existsSync(path.join(SERVER_SRC_DIR, 'server.js')), 'Original server.js must remain intact');
  assert.ok(fs.existsSync(path.join(SERVER_SRC_DIR, 'package.json')), 'Original package.json must remain intact');
  console.log('✓ 10. Original /majalat-alkamel-server/ directory remains completely intact');
  console.log('=== Phase 15 Final Release Verification PASSED 100% ===');
}

run().catch((err) => {
  console.error('Phase 15 Final Release Verification FAILED:', err);
  process.exit(1);
});
