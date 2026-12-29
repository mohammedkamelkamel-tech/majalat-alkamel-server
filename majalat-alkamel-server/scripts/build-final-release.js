'use strict';

/**
 * Majalat Alkamel — Phase 15 Clean Final Release Builder (Windows 10 Offline LAN Edition)
 *
 * Builds /majalat-alkamel-release/ cleanly from /majalat-alkamel-server/ WITHOUT
 * modifying or deleting any original source files, active magazine.db, uploads, or backups.
 *
 * Features:
 * - Bundles ONLY production runtime dependencies from node_modules (zero dev bloat like @yao-pkg/pkg)
 *   so the release runs 100% offline on Windows 10 without running `npm install`.
 * - Initializes a clean, integrity-checked SQLite database (magazine.db) configured for:
 *     Host: 10.10.10.10 | Editable Port: 3000 | Movies Root: H:\افلام
 * - Creates a verified initial backup snapshot inside backups/.
 * - Leaves admin_users empty (zero hardcoded passwords) so the owner creates the first Admin securely
 *   via install-windows.bat or on first visit to /admin.
 * - Verifies zero external internet/CDN URLs in public/ assets.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const SOURCE_DIR = path.resolve(__dirname, '..');
const WORKSPACE_ROOT = path.resolve(SOURCE_DIR, '..');
const RELEASE_DIR = path.join(WORKSPACE_ROOT, 'majalat-alkamel-release');

const ROOT_FILES_TO_COPY = [
  'server.js',
  'package.json',
  'package-lock.json',
  'ecosystem.config.cjs',
  'README-AR.md',
  'install-windows.bat',
  'start-server.bat',
  'stop-server.bat',
  'configure-firewall.bat',
  'enable-autostart.bat',
  'disable-autostart.bat',
  'create-shortcuts.bat',
  'backup-now.bat',
  'setup-and-run.bat',
  'start-magazine.bat',
  'firewall-setup.bat',
  'maintenance.html'
];

const OPTIONAL_ROOT_FILES = ['.env.example'];

const DIRS_TO_COPY = [
  'assets',
  'config',
  'database',
  'lib',
  'server',
  'public',
  'windows-gui'
];

const DOC_FILES_TO_COPY = [
  '01-دليل-التشغيل-والتثبيت-Windows10.md',
  '02-دليل-إضافة-الأفلام-والأقسام.md',
  '03-دليل-إدارة-المستخدمين-والصلاحيات.md',
  '04-تقرير-الاختبارات-النهائية.md',
  '05-تقرير-المراجعة-النهائية-المرحلة-16.md'
];

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function copyRecursive(src, dst) {
  const stat = fs.statSync(src);
  if (stat.isDirectory()) {
    fs.mkdirSync(dst, { recursive: true });
    for (const entry of fs.readdirSync(src)) {
      copyRecursive(path.join(src, entry), path.join(dst, entry));
    }
  } else {
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  }
}

function listAllFiles(dir, baseDir = dir, acc = []) {
  if (!fs.existsSync(dir)) return acc;
  for (const entry of fs.readdirSync(dir)) {
    const full = path.join(dir, entry);
    const stat = fs.statSync(full);
    if (stat.isDirectory()) {
      listAllFiles(full, baseDir, acc);
    } else {
      acc.push({
        rel: path.relative(baseDir, full).replace(/\\/g, '/'),
        full,
        size: stat.size
      });
    }
  }
  return acc;
}

function collectProdNodeModules(sourceDir) {
  const lockPath = path.join(sourceDir, 'package-lock.json');
  const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  const packages = lock.packages || {};
  const prodRelPaths = [];

  for (const [pkgPath, meta] of Object.entries(packages)) {
    if (!pkgPath.startsWith('node_modules/')) continue;
    if (meta && (meta.dev === true || meta.devOptional === true)) continue;
    prodRelPaths.push(pkgPath);
  }

  // Sort parent paths first so nested node_modules copy cleanly after top-level
  prodRelPaths.sort((a, b) => a.length - b.length);
  return prodRelPaths;
}

function copySinglePackageDir(srcDir, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir)) {
    if (entry === 'node_modules') continue; // handled explicitly if production nested dep
    const s = path.join(srcDir, entry);
    const d = path.join(dstDir, entry);
    const st = fs.statSync(s);
    if (st.isDirectory()) {
      copySinglePackageDir(s, d);
    } else {
      fs.copyFileSync(s, d);
    }
  }
}

function verifyOfflinePublicAssets(publicDir) {
  const files = listAllFiles(publicDir).filter((f) => /\.(html|js|css)$/i.test(f.rel));
  const cdnDomainPattern = /(fonts\.googleapis\.com|fonts\.gstatic\.com|unpkg\.com|cdn\.jsdelivr\.net|cdnjs\.cloudflare\.com|cdn\.tailwindcss\.com|ajax\.googleapis\.com|stackpath\.bootstrapcdn\.com|\/\/cdn\.)/i;
  const externalAssetLoadPattern = /(?:src|href|@import|url\s*\(|fetch\s*\()\s*['"`]?\s*(https?:\/\/(?!(?:10\.10\.10\.10|localhost|127\.0\.0\.1|www\.w3\.org\/2000\/svg)))/i;
  const violations = [];

  for (const f of files) {
    const content = fs.readFileSync(f.full, 'utf8');
    const lines = content.split(/\r?\n/);
    lines.forEach((line, idx) => {
      if (cdnDomainPattern.test(line) || externalAssetLoadPattern.test(line)) {
        violations.push(`${f.rel}:${idx + 1}: ${line.trim().slice(0, 140)}`);
      }
    });
  }
  return violations;
}

function buildFinalRelease() {
  console.log('============================================================');
  console.log('  بناء حزمة الإصدار النهائي — استراحة الكامل (Windows 10 LAN)');
  console.log('============================================================');

  // Safely recreate ONLY the target release output folder (never touch SOURCE_DIR!)
  if (fs.existsSync(RELEASE_DIR)) {
    fs.rmSync(RELEASE_DIR, { recursive: true, force: true });
  }
  fs.mkdirSync(RELEASE_DIR, { recursive: true });

  // 1. Copy root files & Windows scripts
  for (const rel of ROOT_FILES_TO_COPY) {
    const src = path.join(SOURCE_DIR, rel);
    if (!fs.existsSync(src)) {
      throw new Error(`الملف المطلوب غير موجود في المصدر: ${rel}`);
    }
    fs.copyFileSync(src, path.join(RELEASE_DIR, rel));
  }
  for (const rel of OPTIONAL_ROOT_FILES) {
    const src = path.join(SOURCE_DIR, rel);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, path.join(RELEASE_DIR, rel));
    }
  }

  // 2. Copy application directories (config, database, lib, server, public)
  for (const dir of DIRS_TO_COPY) {
    const src = path.join(SOURCE_DIR, dir);
    if (!fs.existsSync(src)) {
      throw new Error(`المجلد المطلوب غير موجود في المصدر: ${dir}`);
    }
    copyRecursive(src, path.join(RELEASE_DIR, dir));
  }

  // Keep built-in themes (e.g. straha-green) in public/themes while removing any local non-builtin uploaded themes
  const { BUILTIN_THEMES } = require(path.join(SOURCE_DIR, 'lib', 'themes.js'));
  const builtinThemeIds = new Set((BUILTIN_THEMES || []).map((t) => t.id));
  const releaseThemesDir = path.join(RELEASE_DIR, 'public', 'themes');
  fs.mkdirSync(releaseThemesDir, { recursive: true });
  for (const entry of fs.readdirSync(releaseThemesDir)) {
    if (!builtinThemeIds.has(entry)) {
      fs.rmSync(path.join(releaseThemesDir, entry), { recursive: true, force: true });
    }
  }

  // 3. Copy database initialization helper script
  fs.mkdirSync(path.join(RELEASE_DIR, 'scripts'), { recursive: true });
  fs.copyFileSync(
    path.join(SOURCE_DIR, 'scripts', 'init-release-db.js'),
    path.join(RELEASE_DIR, 'scripts', 'init-release-db.js')
  );

  // 4. Copy Arabic user guides & final test report
  fs.mkdirSync(path.join(RELEASE_DIR, 'docs'), { recursive: true });
  for (const docFile of DOC_FILES_TO_COPY) {
    const src = path.join(SOURCE_DIR, 'docs', docFile);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, path.join(RELEASE_DIR, 'docs', docFile));
    }
  }

  // 5. Copy ONLY production runtime dependencies from node_modules for 100% offline Windows startup
  const prodPkgs = collectProdNodeModules(SOURCE_DIR);
  let copiedPkgCount = 0;
  for (const relPkg of prodPkgs) {
    const srcPkg = path.join(SOURCE_DIR, relPkg);
    const dstPkg = path.join(RELEASE_DIR, relPkg);
    if (!fs.existsSync(srcPkg)) continue;
    copySinglePackageDir(srcPkg, dstPkg);
    copiedPkgCount += 1;
  }

  // Verify sql-wasm.wasm and server.js are bundled
  const wasmPath = path.join(RELEASE_DIR, 'node_modules', 'sql.js', 'dist', 'sql-wasm.wasm');
  if (!fs.existsSync(wasmPath)) {
    throw new Error('ملف sql-wasm.wasm مفقود من حزمة الإنتاج!');
  }
  const bundledServerJs = path.join(RELEASE_DIR, 'server.js');
  if (!fs.existsSync(bundledServerJs)) {
    throw new Error('ملف server.js مفقود من حزمة الإنتاج!');
  }

  // If unified Single-EXE Alkamel-Straha.exe was built in dist/, copy it into RELEASE_DIR
  const distExecutables = ['Alkamel-Straha.exe'];
  for (const exeName of distExecutables) {
    const srcExe = path.join(SOURCE_DIR, 'dist', exeName);
    if (fs.existsSync(srcExe)) {
      fs.copyFileSync(srcExe, path.join(RELEASE_DIR, exeName));
    }
  }

  // 6. Initialize clean release SQLite database + initial verified backup inside RELEASE_DIR
  execFileSync(
    process.execPath,
    [
      path.join(RELEASE_DIR, 'scripts', 'init-release-db.js'),
      '--init',
      '--create-initial-backup',
      '--target-dir',
      RELEASE_DIR,
      '--host',
      '10.10.10.10',
      '--port',
      '3000',
      '--movies-root',
      'H:\\افلام'
    ],
    { stdio: 'inherit' }
  );

  // 7. Verify 100% offline public assets (0 external CDN/internet links)
  const offlineViolations = verifyOfflinePublicAssets(path.join(RELEASE_DIR, 'public'));
  if (offlineViolations.length > 0) {
    throw new Error(`تم العثور على روابط خارجية في الواجهة:\n${offlineViolations.join('\n')}`);
  }

  // 8. Build RELEASE-MANIFEST.json with checksums and metadata
  const pkgJson = JSON.parse(fs.readFileSync(path.join(RELEASE_DIR, 'package.json'), 'utf8'));
  const backupsDir = path.join(RELEASE_DIR, 'backups');
  const backupFiles = fs.readdirSync(backupsDir).filter((f) => f.toLowerCase().endsWith('.zip')).sort();
  const dbPath = path.join(RELEASE_DIR, 'magazine.db');
  const allReleaseFiles = listAllFiles(RELEASE_DIR);
  const totalBytes = allReleaseFiles.reduce((sum, f) => sum + f.size, 0);

  const manifest = {
    product: 'استراحة الكامل (Alkamel Straha)',
    edition: 'Windows 10 Offline LAN Final Release',
    version: pkgJson.version || '2.0.0',
    builtAt: new Date().toISOString(),
    networkDefaults: {
      host: '10.10.10.10',
      port: 3000,
      portEditable: true,
      mode: 'offline-local-lan'
    },
    mediaLibraryDefaults: {
      moviesRootPath: 'H:\\افلام',
      arabic2025Path: 'H:\\افلام\\افلام عربي\\2025 عربي'
    },
    security: {
      hardcodedAdminCredentials: false,
      firstAdminSetupMethod: 'install-windows.bat (--interactive-admin) OR first visit to /admin',
      passwordHashAlgorithm: 'scrypt (per-user 16-byte random salt)',
      firewallScope: 'LocalSubnet only (private/domain profile)'
    },
    offlineVerification: {
      externalUrlsInPublicAssets: 0,
      bundledProdPackagesCount: copiedPkgCount,
      devDependenciesExcluded: true,
      requiresInternet: false
    },
    database: {
      file: 'magazine.db',
      sizeBytes: fs.statSync(dbPath).size,
      sha256: sha256File(dbPath),
      initialBackups: backupFiles.map((name) => {
        const full = path.join(backupsDir, name);
        return {
          name,
          sizeBytes: fs.statSync(full).size,
          sha256: sha256File(full)
        };
      })
    },
    stats: {
      totalFiles: allReleaseFiles.length,
      totalSizeBytes: totalBytes,
      totalSizeMB: Number((totalBytes / (1024 * 1024)).toFixed(2))
    }
  };

  fs.writeFileSync(
    path.join(RELEASE_DIR, 'RELEASE-MANIFEST.json'),
    `${JSON.stringify(manifest, null, 2)}\n`,
    'utf8'
  );

  console.log('');
  console.log(`[OK] تم بناء حزمة الإصدار النهائي بنجاح في: ${RELEASE_DIR}`);
  console.log(`[OK] إجمالي الملفات: ${manifest.stats.totalFiles} | الحجم: ${manifest.stats.totalSizeMB} MB`);
  console.log(`[OK] حزم التشغيل المدمجة (بدون إنترنت): ${copiedPkgCount} | الروابط الخارجية: 0`);
  console.log(`[OK] النسخة الاحتياطية الأولية: ${backupFiles.join(', ')}`);
}

buildFinalRelease();
