'use strict';

/**
 * Majalat Alkamel — Phase 15 Database Initializer, Secure First-Admin Installer & Backup CLI
 *
 * Modes:
 *   node scripts/init-release-db.js --init [--target-dir <dir>] [--host 10.10.10.10] [--port 3000] [--movies-root "H:\افلام"]
 *   node scripts/init-release-db.js --interactive-admin [--target-dir <dir>]
 *   node scripts/init-release-db.js --backup-only [--target-dir <dir>] [--label manual]
 *   node scripts/init-release-db.js --print-port [--target-dir <dir>]
 *   node scripts/init-release-db.js --print-host [--target-dir <dir>]
 *
 * Security & Safety:
 * - Never deletes or overwrites an existing magazine.db or existing admin accounts.
 * - Hashes admin passwords with scrypt (per-user 16-byte random salt); never hardcodes credentials.
 */

const fs = require('fs');
const path = require('path');
const readline = require('readline');

const {
  sanitizeHost,
  sanitizeBindAddress,
  sanitizePort
} = require('../config');

const {
  ROLE_PERMISSIONS,
  createDatabase,
  ensureDefaultSettings,
  hashPassword,
  setSetting,
  logActivity,
  logAuthEvent,
  createBackupSnapshot,
  listBackupSnapshots
} = require('../database');

function parseArgs(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next && !next.startsWith('--')) {
      flags[key] = next;
      i += 1;
    } else {
      flags[key] = true;
    }
  }
  return flags;
}

function readConfigAt(targetDir) {
  const cfgPath = path.join(targetDir, 'config', 'server.config.json');
  try {
    if (fs.existsSync(cfgPath)) {
      return { cfgPath, data: JSON.parse(fs.readFileSync(cfgPath, 'utf8')) };
    }
  } catch (_e) { /* fallback */ }
  return {
    cfgPath,
    data: {
      app: { name: 'استراحة الكامل', subtitle: 'المكتبة المحلية المتكاملة', version: '2.1.0', language: 'ar', direction: 'rtl', mode: 'offline-local-lan' },
      server: { host: '10.10.10.10', bindAddress: '10.10.10.10', port: 3000, autoFallbackBind: true, maxConnections: 200, keepAliveTimeoutMs: 65000 },
      storage: {
        databaseFile: 'magazine.db',
        backupsDir: 'backups',
        uploadsDir: 'uploads',
        postersDir: 'uploads/posters',
        logsDir: 'logs',
        pidFile: 'runtime/server.pid',
        defaultLibraryDir: 'library',
        moviesRootPath: 'H:\\افلام',
        defaultMoviesScanPath: 'H:\\افلام\\افلام عربي\\2025 عربي'
      },
      windows: {
        targetOS: 'Windows 10 / 11 (x64)',
        firewallRuleName: 'Alkamel Magazine',
        scheduledTaskName: 'AlkamelMagazineServer',
        recommendedStaticIp: '10.10.10.10',
        recommendedSubnetMask: '255.255.255.0'
      }
    }
  };
}

function writeConfigAt(cfgPath, data) {
  fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
  fs.writeFileSync(cfgPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

function ensureStarterSections(db, moviesRootPath, defaultArabic2025Path) {
  const countRow = db.prepare('SELECT COUNT(*) AS cnt FROM sections').get();
  if (countRow && Number(countRow.cnt) > 0) {
    // Preserve existing user sections untouched!
    return;
  }

  const insertSec = db.prepare(`
    INSERT INTO sections (
      parent_id, name, subtitle, section_type, gradient, icon,
      scan_paths_json, auto_scan_enabled, content_mode, allow_downloads, is_hidden, sort_order
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
  `);

  const moviesRes = insertSec.run(
    null,
    'أفلام',
    'مكتبة الأفلام المحلية التلقائية',
    'movies',
    'from-amber-600 via-rose-800 to-slate-950',
    'film',
    JSON.stringify([moviesRootPath]),
    1,
    'both',
    1,
    0
  );
  const moviesId = Number(moviesRes.lastInsertRowid);

  const arabic2025Res = insertSec.run(
    moviesId,
    'أفلام عربي 2025',
    'أحدث الأفلام العربية 2025',
    'movies',
    'from-rose-600 via-amber-800 to-slate-950',
    'film',
    JSON.stringify([defaultArabic2025Path]),
    1,
    'both',
    1,
    0
  );
  const arabic2025Id = Number(arabic2025Res.lastInsertRowid);

  // Sync library_paths table so Admin Dashboard & Library Paths panel show configured movie roots immediately
  const insertLibPath = db.prepare(`
    INSERT OR IGNORE INTO library_paths (label, disk_path, section_id, media_type, is_enabled, auto_scan)
    VALUES (?, ?, ?, 'movies', 1, 1)
  `);
  insertLibPath.run('أفلام (المكتبة الرئيسية)', moviesRootPath, moviesId);
  insertLibPath.run('أفلام عربي 2025', defaultArabic2025Path, arabic2025Id);

  insertSec.run(
    null,
    'مسلسلات',
    'المسلسلات والحلقات المنظمة',
    'movies',
    'from-indigo-600 via-blue-900 to-slate-950',
    'tv',
    JSON.stringify([]),
    1,
    'both',
    1,
    1
  );

  insertSec.run(
    null,
    'برامج وتطبيقات',
    'البرامج والملفات الجاهزة للتنزيل المحلي',
    'downloads',
    'from-emerald-600 via-teal-900 to-slate-950',
    'download',
    JSON.stringify([]),
    1,
    'both',
    1,
    2
  );

  insertSec.run(
    null,
    'مقالات وتقارير',
    'المقالات والأخبار المحلية لاستراحة الكامل',
    'articles',
    'from-sky-600 via-cyan-900 to-slate-950',
    'book',
    JSON.stringify([]),
    0,
    'manual',
    1,
    3
  );
}

function askQuestion(rl, promptText) {
  return new Promise((resolve) => rl.question(promptText, (ans) => resolve(String(ans || '').trim())));
}

function askHiddenPassword(promptText) {
  return new Promise((resolve) => {
    if (!process.stdin.isTTY) {
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      rl.question(promptText, (ans) => {
        rl.close();
        resolve(String(ans || '').trim());
      });
      return;
    }
    process.stdout.write(promptText);
    const stdin = process.stdin;
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    let pw = '';
    const onData = (ch) => {
      if (ch === '\r' || ch === '\n' || ch === '\u0004') {
        stdin.setRawMode(false);
        stdin.pause();
        stdin.removeListener('data', onData);
        process.stdout.write('\n');
        resolve(pw);
      } else if (ch === '\u0003') {
        stdin.setRawMode(false);
        process.stdout.write('\n');
        process.exit(1);
      } else if (ch === '\u007f' || ch === '\b') {
        if (pw.length > 0) {
          pw = pw.slice(0, -1);
          process.stdout.write('\b \b');
        }
      } else {
        pw += ch;
        process.stdout.write('*');
      }
    };
    stdin.on('data', onData);
  });
}

async function run() {
  const flags = parseArgs(process.argv.slice(2));
  const targetDir = path.resolve(flags['target-dir'] || path.resolve(__dirname, '..'));
  const { cfgPath, data: cfg } = readConfigAt(targetDir);

  if (flags['print-port']) {
    process.stdout.write(String(sanitizePort(cfg?.server?.port, 3000)));
    return;
  }
  if (flags['print-host']) {
    process.stdout.write(String(sanitizeHost(cfg?.server?.host, '10.10.10.10')));
    return;
  }

  const host = sanitizeHost(flags.host || cfg?.server?.host || '10.10.10.10', '10.10.10.10');
  const bindAddress = sanitizeBindAddress(flags['bind-host'] || flags.host || cfg?.server?.bindAddress || host, host);
  const port = sanitizePort(flags.port || cfg?.server?.port || 3000, 3000);
  const moviesRootPath = String(flags['movies-root'] || cfg?.storage?.moviesRootPath || 'H:\\افلام').trim() || 'H:\\افلام';
  const defaultArabicPath = String(
    flags['arabic-movies-path'] ||
      cfg?.storage?.defaultMoviesScanPath ||
      `${moviesRootPath.replace(/[\\/]+$/, '')}\\افلام عربي\\2025 عربي`
  ).trim();

  // Persist updated config if init or custom flags provided
  if (flags.init || flags.host || flags.port || flags['movies-root']) {
    cfg.server = {
      ...(cfg.server || {}),
      host,
      bindAddress,
      port,
      autoFallbackBind: true
    };
    cfg.storage = {
      ...(cfg.storage || {}),
      moviesRootPath,
      defaultMoviesScanPath: defaultArabicPath
    };
    writeConfigAt(cfgPath, cfg);
  }

  // Ensure standard runtime directories exist
  for (const rel of [
    'backups',
    'logs',
    'runtime',
    'library',
    path.join('uploads', 'posters'),
    path.join('uploads', 'avatars'),
    path.join('uploads', 'announcements'),
    path.join('uploads', 'files')
  ]) {
    fs.mkdirSync(path.join(targetDir, rel), { recursive: true });
  }

  const dbPath = path.join(targetDir, cfg?.storage?.databaseFile || 'magazine.db');
  const backupsDir = path.join(targetDir, cfg?.storage?.backupsDir || 'backups');
  const sqlWasmCandidates = [
    path.join(targetDir, 'node_modules', 'sql.js', 'dist', 'sql-wasm.wasm'),
    path.join(__dirname, '..', 'node_modules', 'sql.js', 'dist', 'sql-wasm.wasm')
  ];
  const sqlWasmPath = sqlWasmCandidates.find((p) => fs.existsSync(p));
  if (!sqlWasmPath) {
    throw new Error('لم يتم العثور على sql-wasm.wasm داخل node_modules/sql.js.');
  }

  const db = await createDatabase(dbPath, sqlWasmPath);
  try {
    ensureDefaultSettings(db);
    setSetting(db, 'server_host', host);
    setSetting(db, 'server_bind_host', bindAddress);
    setSetting(db, 'server_port', String(port));
    setSetting(db, 'movies_root_path', moviesRootPath);
    setSetting(db, 'default_movies_scan_path', defaultArabicPath);
    ensureStarterSections(db, moviesRootPath, defaultArabicPath);

    const uploadsDir = path.join(path.dirname(dbPath), 'uploads');
    const postersDir = path.join(uploadsDir, 'posters');
    const announcementsDir = path.join(uploadsDir, 'announcements');
    const bannersDir = path.join(uploadsDir, 'banners');

    if (flags['backup-only']) {
      const snap = createBackupSnapshot(db, backupsDir, String(flags.label || 'manual'), {
        postersDir,
        uploadsDir,
        announcementsDir,
        bannersDir
      });
      console.log(`[OK] تم إنشاء نسخة احتياطية جديدة (ZIP) بنجاح: ${snap.name} (${snap.sizeBytes} bytes)`);
      return;
    }

    if (flags['interactive-admin']) {
      const existingAdmins = Number(db.prepare('SELECT COUNT(*) AS cnt FROM admin_users WHERE is_active = 1').get()?.cnt || 0);
      if (existingAdmins > 0) {
        console.log('[OK] يوجد حساب مدير عام مُعدّ مسبقاً في قاعدة البيانات (لم يتم تغييره).');
      } else {
        console.log('');
        console.log('============================================================');
        console.log('   إنشاء حساب المدير العام الأول لاستراحة الكامل (بشكل آمن)');
        console.log('============================================================');
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        let username = '';
        while (!/^[a-z0-9._-]{3,32}$/.test(username)) {
          const rawUser = await askQuestion(rl, 'أدخل اسم مستخدم المدير (إنجليزي مثل admin): ');
          username = (rawUser || 'admin').toLowerCase();
          if (!/^[a-z0-9._-]{3,32}$/.test(username)) {
            console.log('[تنبيه] اسم المستخدم يجب أن يكون بين 3 و 32 حرفاً إنجليزياً أو أرقاماً.');
          }
        }
        const displayName = (await askQuestion(rl, 'الاسم الظاهر للمدير (الافتراضي: المدير العام): ')) || 'المدير العام';
        rl.close();

        let password = '';
        while (password.length < 6) {
          const p1 = await askHiddenPassword('أدخل كلمة مرور قوية (6 أحرف على الأقل): ');
          if (p1.length < 6) {
            console.log('[تنبيه] كلمة المرور قصيرة جداً، أدخل 6 أحرف على الأقل.');
            continue;
          }
          const p2 = await askHiddenPassword('أعد كتابة كلمة المرور للتأكيد: ');
          if (p1 !== p2) {
            console.log('[تنبيه] كلمتا المرور غير متطابقتين، حاول مجدداً.');
            continue;
          }
          password = p1;
        }

        const { salt, hash } = hashPassword(password);
        const ins = db.prepare(`
          INSERT INTO admin_users (username, display_name, role, permissions_json, password_salt, password_hash, is_active)
          VALUES (?, ?, 'admin', ?, ?, ?, 1)
        `).run(username, displayName, JSON.stringify(ROLE_PERMISSIONS.admin), salt, hash);

        logAuthEvent(db, {
          userId: Number(ins.lastInsertRowid),
          username,
          displayName,
          role: 'admin',
          eventType: 'admin_setup',
          ipAddress: '127.0.0.1',
          userAgent: 'Windows-Installer-CLI',
          details: 'إنشاء حساب المدير العام الأول بأمان أثناء التثبيت'
        });
        logActivity(db, username, 'تثبيت استراحة الكامل', 'تم إنشاء حساب المدير الأول وتهيئة قاعدة البيانات');
        console.log(`[OK] تم إنشاء حساب المدير العام (${username}) وتشفير كلمة المرور بنجاح.`);
      }
    }

    db.persist(true);

    // Ensure at least one verified initial ZIP backup exists
    const existingSnaps = listBackupSnapshots(backupsDir);
    if (existingSnaps.length === 0 || flags['create-initial-backup']) {
      const snap = createBackupSnapshot(db, backupsDir, 'initial-release', {
        postersDir,
        uploadsDir,
        announcementsDir,
        bannersDir
      });
      console.log(`[OK] تم إنشاء النسخة الاحتياطية الأولية (ZIP): ${snap.name}`);
    }

    // Verify SQLite integrity
    const integrity = db.prepare('PRAGMA integrity_check;').get();
    const okVal = String(Object.values(integrity || {})[0] || '').toLowerCase();
    if (okVal !== 'ok') {
      throw new Error(`SQLite integrity check failed: ${okVal}`);
    }

    console.log(`[OK] تم تجهيز قاعدة البيانات بنجاح: ${dbPath}`);
    console.log(`[OK] عنوان السيرفر: http://${host}:${port} | مكتبة الأفلام: ${moviesRootPath}`);
  } finally {
    db.close();
  }
}

run().catch((err) => {
  console.error('[ERROR] init-release-db failed:', err.message || err);
  process.exit(1);
});
