'use strict';

/**
 * Unified Single-EXE Windows x64 Builder for استراحة الكامل (Alkamel-Straha.exe)
 *
 * Produces ONE self-contained executable: dist/Alkamel-Straha.exe
 * which embeds:
 *   - Native dark RTL Windows Manager GUI (AlkamelManager.cs)
 *   - Multi-size Windows icon (assets/straha.ico) & logo (assets/straha-logo.png)
 *   - Offline maintenance page (public/maintenance.html)
 *   - Complete Node.js server engine + sql-wasm.wasm + public/ + config/ + database/ + lib/
 *     (either as compressed @yao-pkg/pkg binary `alkamel-engine.exe.gz` OR compressed
 *     portable Node.js bundle `alkamel-portable-bundle.zip` if remote pkg-fetch is unavailable)
 *
 * Guarantees:
 *   1. NEVER triggers "Building base binary from source" in @yao-pkg/pkg.
 *   2. NEVER outputs multiple separate EXEs (no Alkamel-Server.exe, no Alkamel-Magazine.exe).
 *   3. Works standalone from any empty folder on Windows with zero external files required.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { spawn, execFileSync } = require('child_process');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');

const ROOT_DIR = path.resolve(__dirname, '..');
const WORKSPACE_DIR = path.resolve(ROOT_DIR, '..');
const DIST_DIR = path.join(ROOT_DIR, 'dist');
const DEFAULT_OUTPUT = path.join(DIST_DIR, 'Alkamel-Straha.exe');
const STAGE_DIR = path.join(ROOT_DIR, '.single-exe-stage');
const GUI_SOURCE_PATH = path.join(ROOT_DIR, 'windows-gui', 'AlkamelManager.cs');
const MANAGER_ICON_PATH = path.join(ROOT_DIR, 'assets', 'straha.ico');
const MANAGER_LOGO_PATH = path.join(ROOT_DIR, 'assets', 'straha-logo.png');
const MAINTENANCE_HTML_PATH = path.join(ROOT_DIR, 'public', 'maintenance.html');
const CACHE_DIR = path.join(ROOT_DIR, '.pkg-cache');
const MANIFEST_PATH = path.join(DIST_DIR, 'build-manifest.json');
const RELEASE_SOURCE_DIR = path.join(WORKSPACE_DIR, 'majalat-alkamel-release');

// Preferred Node LTS majors for win-x64 (explicitly excludes EOL node18)
const PREFERRED_MAJORS = [22, 20, 24];
const MIN_PREBUILT_BINARY_BYTES = 15 * 1024 * 1024;
const MIN_PKG_EXE_BYTES = 15 * 1024 * 1024;
const MIN_SINGLE_EXE_BYTES = 10 * 1024 * 1024;

function parseArgs(argv) {
  const args = {
    output: DEFAULT_OUTPUT,
    verifyOnly: false,
    allowPortableFallback: false,
    forcePortable: false,
    targets: null
  };

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--verify-only') {
      args.verifyOnly = true;
    } else if (token === '--allow-portable-fallback') {
      args.allowPortableFallback = true;
    } else if (token === '--force-portable') {
      args.forcePortable = true;
      args.allowPortableFallback = true;
    } else if (token === '--output' && argv[i + 1]) {
      args.output = path.resolve(ROOT_DIR, argv[++i]);
    } else if (token === '--targets' && argv[i + 1]) {
      args.targets = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
    }
  }
  return args;
}

function parseSemverParts(v) {
  const clean = String(v || '').replace(/^v/i, '');
  const parts = clean.split('.').map((n) => Number.parseInt(n, 10) || 0);
  return [parts[0] || 0, parts[1] || 0, parts[2] || 0];
}

function compareSemverDesc(a, b) {
  const pa = parseSemverParts(a);
  const pb = parseSemverParts(b);
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pb[i] - pa[i];
  }
  return 0;
}

function readJsonIfExists(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (_err) {
    return null;
  }
}

function getGithubHeaders(accept = 'application/vnd.github+json') {
  const headers = {
    'User-Agent': 'alkamel-straha-single-exe-builder/3.0',
    Accept: accept
  };
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '';
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  return headers;
}

function getInstalledPkgFetchMeta() {
  const pkgFetchDir = path.join(ROOT_DIR, 'node_modules', '@yao-pkg', 'pkg-fetch');
  const pkgJson = readJsonIfExists(path.join(pkgFetchDir, 'package.json'));
  const patches = readJsonIfExists(path.join(pkgFetchDir, 'patches', 'patches.json'));

  if (!pkgJson) {
    return { installed: false, pkgFetchDir };
  }

  const version = String(pkgJson.version || '3.6.0');
  const [major, minor] = parseSemverParts(version);
  const minorTag = `v${major}.${minor}`;
  const exactTag = `v${version}`;

  let exportedTag = minorTag;
  try {
    const placesMod = require(path.join(pkgFetchDir, 'lib-es5', 'places.js'));
    if (placesMod && typeof placesMod.tag === 'string' && placesMod.tag) {
      exportedTag = placesMod.tag;
    }
  } catch (_err) {
    // Fallback to minorTag
  }

  const versionsByMajor = new Map();
  if (patches && typeof patches === 'object') {
    for (const key of Object.keys(patches)) {
      if (!/^v\d+\.\d+\.\d+$/.test(key)) continue;
      const [m] = parseSemverParts(key);
      if (!versionsByMajor.has(m)) versionsByMajor.set(m, []);
      versionsByMajor.get(m).push(key);
    }
    for (const list of versionsByMajor.values()) {
      list.sort(compareSemverDesc);
    }
  }

  return {
    installed: true,
    pkgFetchDir,
    version,
    minorTag,
    exactTag,
    exportedTag,
    versionsByMajor
  };
}

async function fetchGithubReleases() {
  const url = 'https://api.github.com/repos/yao-pkg/pkg-fetch/releases?per_page=15';
  try {
    const res = await fetch(url, {
      headers: getGithubHeaders(),
      redirect: 'follow',
      signal: AbortSignal.timeout(20000)
    });
    if (!res.ok) {
      console.warn(`[WARN] GitHub Releases API returned HTTP ${res.status}; will verify direct asset URLs.`);
      return [];
    }
    const data = await res.json();
    return Array.isArray(data) ? data : [];
  } catch (err) {
    console.warn(`[WARN] Could not query GitHub Releases API: ${err.message}`);
    return [];
  }
}

async function probeDirectDownloadUrl(url) {
  try {
    const headRes = await fetch(url, {
      method: 'HEAD',
      headers: getGithubHeaders('*/*'),
      redirect: 'follow',
      signal: AbortSignal.timeout(20000)
    });
    if (headRes.ok) {
      const len = Number.parseInt(headRes.headers.get('content-length') || '0', 10) || 0;
      return { ok: true, status: headRes.status, size: len, finalUrl: headRes.url || url };
    }
    if (headRes.status === 405 || headRes.status === 403) {
      const rangeRes = await fetch(url, {
        method: 'GET',
        headers: { ...getGithubHeaders('*/*'), Range: 'bytes=0-0' },
        redirect: 'follow',
        signal: AbortSignal.timeout(20000)
      });
      if (rangeRes.body && typeof rangeRes.body.cancel === 'function') {
        await rangeRes.body.cancel().catch(() => {});
      }
      if (rangeRes.status === 200 || rangeRes.status === 206) {
        const cr = rangeRes.headers.get('content-range') || '';
        const match = cr.match(/\/(\d+)$/);
        const len = match
          ? Number.parseInt(match[1], 10)
          : (Number.parseInt(rangeRes.headers.get('content-length') || '0', 10) || 0);
        return { ok: true, status: rangeRes.status, size: len, finalUrl: rangeRes.url || url };
      }
      return { ok: false, status: rangeRes.status, size: 0, finalUrl: url };
    }
    return { ok: false, status: headRes.status, size: 0, finalUrl: url };
  } catch (err) {
    return { ok: false, status: 0, size: 0, error: err.message, finalUrl: url };
  }
}

async function discoverAvailablePrebuiltCandidates(meta, requestedTargets) {
  const candidates = [];
  if (!meta.installed) {
    console.warn('[WARN] @yao-pkg/pkg-fetch is not installed in node_modules.');
    return candidates;
  }

  const majorsToCheck = requestedTargets
    ? requestedTargets
        .map((t) => {
          const m = String(t).match(/^node(\d+)/i);
          return m ? Number.parseInt(m[1], 10) : null;
        })
        .filter((n) => Number.isInteger(n) && n >= 20)
    : PREFERRED_MAJORS;

  const uniqueMajors = [...new Set(majorsToCheck)];
  const releases = await fetchGithubReleases();
  const preferredTags = [...new Set([meta.exportedTag, meta.minorTag, meta.exactTag].filter(Boolean))];

  console.log(`[INFO] Installed @yao-pkg/pkg-fetch v${meta.version} (tags: ${preferredTags.join(', ')})`);

  for (const major of uniqueMajors) {
    const supportedVersions = meta.versionsByMajor.get(major) || [];
    if (supportedVersions.length === 0) {
      console.log(`[CHECK] node${major}-win-x64: not listed in patches.json -> skipped`);
      continue;
    }

    let found = null;

    for (let idx = 0; idx < supportedVersions.length; idx++) {
      const candidateNodeVersion = supportedVersions[idx];
      const assetName = `node-${candidateNodeVersion}-win-x64`;
      const target = idx === 0
        ? `node${major}-win-x64`
        : `node${candidateNodeVersion.replace(/^v/i, '')}-win-x64`;

      if (releases.length > 0) {
        const sortedReleases = [...releases].sort((a, b) => {
          const aPref = preferredTags.includes(a.tag_name) ? 0 : 1;
          const bPref = preferredTags.includes(b.tag_name) ? 0 : 1;
          return aPref - bPref;
        });

        for (const rel of sortedReleases) {
          const assets = Array.isArray(rel.assets) ? rel.assets : [];
          const asset = assets.find((a) => a && a.name === assetName);
          if (asset && asset.browser_download_url && (asset.size || 0) >= MIN_PREBUILT_BINARY_BYTES) {
            found = {
              target,
              major,
              nodeVersion: candidateNodeVersion,
              assetName,
              releaseTag: rel.tag_name,
              downloadUrl: asset.browser_download_url,
              size: asset.size
            };
            break;
          }
        }
      }

      if (!found) {
        for (const tag of preferredTags) {
          const directUrl = `https://github.com/yao-pkg/pkg-fetch/releases/download/${tag}/${assetName}`;
          const probe = await probeDirectDownloadUrl(directUrl);
          if (probe.ok && (probe.size === 0 || probe.size >= MIN_PREBUILT_BINARY_BYTES)) {
            found = {
              target,
              major,
              nodeVersion: candidateNodeVersion,
              assetName,
              releaseTag: tag,
              downloadUrl: directUrl,
              size: probe.size
            };
            break;
          }
        }
      }

      if (found) break;
    }

    if (found) {
      const sizeMb = found.size ? `${(found.size / (1024 * 1024)).toFixed(1)} MB` : 'verified';
      console.log(`[OK]    ${found.target}: FOUND prebuilt binary ${found.assetName} in release ${found.releaseTag} (${sizeMb})`);
      candidates.push(found);
    } else {
      console.log(`[MISS]  node${major}-win-x64: no prebuilt win-x64 binary available remotely (will NOT build from source)`);
    }
  }

  return candidates;
}

async function downloadPrebuiltBinaryToCache(candidate, meta) {
  const cacheTags = [...new Set([meta.exportedTag, meta.minorTag, candidate.releaseTag].filter(Boolean))];
  const primaryTag = cacheTags[0] || 'v3.6';
  const primaryDir = path.join(CACHE_DIR, primaryTag);
  fs.mkdirSync(primaryDir, { recursive: true });

  const cachedFileName = `fetched-${candidate.nodeVersion}-win-x64`;
  const primaryFilePath = path.join(primaryDir, cachedFileName);

  if (fs.existsSync(primaryFilePath)) {
    const stat = fs.statSync(primaryFilePath);
    if (stat.size >= MIN_PREBUILT_BINARY_BYTES && (!candidate.size || stat.size === candidate.size)) {
      console.log(`[CACHE] Reusing verified prebuilt binary: ${primaryFilePath} (${(stat.size / (1024 * 1024)).toFixed(1)} MB)`);
      return primaryFilePath;
    }
  }

  const tmpPath = `${primaryFilePath}.part`;
  if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);

  console.log(`[FETCH] Downloading verified prebuilt binary: ${candidate.downloadUrl}`);
  const res = await fetch(candidate.downloadUrl, {
    headers: getGithubHeaders('application/octet-stream'),
    redirect: 'follow',
    signal: AbortSignal.timeout(180000)
  });

  if (!res.ok || !res.body) {
    throw new Error(`HTTP ${res.status} while downloading ${candidate.downloadUrl}`);
  }

  await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(tmpPath));

  const stat = fs.statSync(tmpPath);
  if (stat.size < MIN_PREBUILT_BINARY_BYTES) {
    fs.unlinkSync(tmpPath);
    throw new Error(`Downloaded binary is unexpectedly small (${stat.size} bytes).`);
  }

  fs.renameSync(tmpPath, primaryFilePath);
  console.log(`[CACHE] Saved prebuilt binary to ${primaryFilePath} (${(stat.size / (1024 * 1024)).toFixed(1)} MB)`);

  const flatPath = path.join(CACHE_DIR, cachedFileName);
  if (!fs.existsSync(flatPath)) {
    try { fs.copyFileSync(primaryFilePath, flatPath); } catch (_err) { /* non-fatal */ }
  }

  for (const extraTag of cacheTags.slice(1)) {
    const extraDir = path.join(CACHE_DIR, extraTag);
    const extraFile = path.join(extraDir, cachedFileName);
    if (!fs.existsSync(extraFile)) {
      try {
        fs.mkdirSync(extraDir, { recursive: true });
        fs.copyFileSync(primaryFilePath, extraFile);
      } catch (_err) { /* non-fatal */ }
    }
  }

  return primaryFilePath;
}

function killProcessTree(pid) {
  if (!pid) return;
  try {
    if (process.platform === 'win32') {
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
      process.kill(pid, 'SIGKILL');
    }
  } catch (_err) {
    // Process may have already exited
  }
}

async function runPkgWithAntiSourceBuildGuard(candidate, outputPath) {
  const pkgBin = path.join(ROOT_DIR, 'node_modules', '@yao-pkg', 'pkg', 'lib-es5', 'bin.js');
  if (!fs.existsSync(pkgBin)) {
    throw new Error(`@yao-pkg/pkg CLI not found at ${pkgBin}`);
  }

  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  if (fs.existsSync(outputPath)) fs.unlinkSync(outputPath);

  const hostMajor = Number.parseInt(process.versions.node.split('.')[0], 10);
  const pkgArgs = [pkgBin, '.', '--targets', candidate.target, '--output', outputPath];

  if (hostMajor !== candidate.major) {
    console.log(`[INFO] Host Node is v${hostMajor}, target is ${candidate.target} -> adding --no-bytecode for clean cross-version packaging.`);
    pkgArgs.push('--no-bytecode', '--public-packages', '*', '--public');
  }

  console.log(`[BUILD] Running @yao-pkg/pkg for embedded server engine (${candidate.target})...`);

  const env = { ...process.env, PKG_CACHE_PATH: CACHE_DIR };
  delete env.PKG_IGNORE_TAG;

  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, pkgArgs, {
      cwd: ROOT_DIR,
      env,
      stdio: ['ignore', 'pipe', 'pipe']
    });

    let abortedForSourceBuild = false;

    const inspectChunk = (chunk, stream) => {
      const text = chunk.toString('utf8');
      stream.write(text);

      if (
        !abortedForSourceBuild &&
        (
          /Building base binary from source/i.test(text) ||
          /Not found in remote cache/i.test(text) ||
          /Error!\s*404:\s*Not Found/i.test(text)
        )
      ) {
        abortedForSourceBuild = true;
        console.error('\n[GUARD] Detected source-build or 404 fallback in pkg — aborting immediately (source builds are forbidden)!');
        killProcessTree(child.pid);
      }
    };

    child.stdout.on('data', (chunk) => inspectChunk(chunk, process.stdout));
    child.stderr.on('data', (chunk) => inspectChunk(chunk, process.stderr));
    child.on('error', (err) => reject(err));
    child.on('close', (code) => {
      if (abortedForSourceBuild) {
        return reject(new Error(`pkg attempted to build from source for ${candidate.target} (blocked by guard).`));
      }
      if (code !== 0) {
        return reject(new Error(`pkg exited with code ${code} for ${candidate.target}`));
      }
      if (!fs.existsSync(outputPath)) {
        return reject(new Error(`pkg exited 0 but output file missing: ${outputPath}`));
      }
      const stat = fs.statSync(outputPath);
      if (stat.size < MIN_PKG_EXE_BYTES) {
        return reject(new Error(`Generated server engine is unexpectedly small (${stat.size} bytes).`));
      }
      resolve(stat.size);
    });
  });
}

function findWindowsCscExe() {
  if (process.platform !== 'win32') return null;
  const winDir = process.env.WINDIR || 'C:\\Windows';
  const candidates = [
    path.join(winDir, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    path.join(winDir, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe')
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

function copyDirRecursive(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, destPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

async function gzipFileWithSha256(srcFilePath, destGzPath) {
  const hash = crypto.createHash('sha256');
  const readStream = fs.createReadStream(srcFilePath);
  readStream.on('data', (chunk) => hash.update(chunk));
  await pipeline(
    readStream,
    zlib.createGzip({ level: 6 }),
    fs.createWriteStream(destGzPath)
  );
  const sha256 = hash.digest('hex');
  const gzStat = fs.statSync(destGzPath);
  return { sha256, gzBytes: gzStat.size };
}

async function computeFileSha256(filePath) {
  const hash = crypto.createHash('sha256');
  await new Promise((resolve, reject) => {
    const rs = fs.createReadStream(filePath);
    rs.on('data', (c) => hash.update(c));
    rs.on('error', reject);
    rs.on('end', resolve);
  });
  return hash.digest('hex');
}

function cleanupLegacyDistOutputs(keepFilePath) {
  const resolvedKeep = path.resolve(keepFilePath);
  const legacyNames = [
    'Alkamel-Server.exe',
    'Alkamel-Magazine.exe',
    'Majalat-Alkamel-Server-Build10.exe',
    'portable-payload'
  ];
  for (const name of legacyNames) {
    const full = path.join(DIST_DIR, name);
    if (path.resolve(full) === resolvedKeep) continue;
    if (fs.existsSync(full)) {
      fs.rmSync(full, { recursive: true, force: true });
    }
  }
}

function compileSingleExeWithEmbeddedPayload({
  outputPath,
  payloadFilePath,
  payloadResourceName,
  sha256FilePath
}) {
  const cscExe = findWindowsCscExe();
  if (!cscExe) {
    throw new Error('Built-in .NET Framework csc.exe not found on this OS (Windows x64 required to build Alkamel-Straha.exe).');
  }
  if (!fs.existsSync(GUI_SOURCE_PATH)) {
    throw new Error(`Desktop GUI source not found at ${GUI_SOURCE_PATH}`);
  }
  if (!fs.existsSync(payloadFilePath)) {
    throw new Error(`Embedded server payload missing at ${payloadFilePath}`);
  }

  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  if (fs.existsSync(outputPath)) fs.unlinkSync(outputPath);

  console.log(`[SINGLE-EXE] Embedding server payload + GUI + icon + logo + maintenance.html -> ${outputPath}`);

  const cscArgs = [
    '/nologo',
    '/target:winexe',
    '/platform:x64',
    '/optimize+',
    '/codepage:65001',
    '/utf8output',
    '/r:System.dll',
    '/r:System.Drawing.dll',
    '/r:System.Windows.Forms.dll',
    '/r:System.IO.Compression.dll',
    '/r:System.IO.Compression.FileSystem.dll'
  ];

  if (fs.existsSync(MANAGER_ICON_PATH)) {
    cscArgs.push(`/win32icon:${MANAGER_ICON_PATH}`);
    cscArgs.push(`/resource:${MANAGER_ICON_PATH},straha.ico`);
    console.log(`[SINGLE-EXE] Embedded icon: ${path.relative(ROOT_DIR, MANAGER_ICON_PATH)}`);
  }
  if (fs.existsSync(MANAGER_LOGO_PATH)) {
    cscArgs.push(`/resource:${MANAGER_LOGO_PATH},straha-logo.png`);
    console.log(`[SINGLE-EXE] Embedded logo: ${path.relative(ROOT_DIR, MANAGER_LOGO_PATH)}`);
  }
  if (fs.existsSync(MAINTENANCE_HTML_PATH)) {
    cscArgs.push(`/resource:${MAINTENANCE_HTML_PATH},maintenance.html`);
    console.log(`[SINGLE-EXE] Embedded maintenance page: ${path.relative(ROOT_DIR, MAINTENANCE_HTML_PATH)}`);
  }

  cscArgs.push(`/resource:${payloadFilePath},${payloadResourceName}`);
  cscArgs.push(`/resource:${sha256FilePath},alkamel-engine.sha256`);
  cscArgs.push(`/out:${outputPath}`);
  cscArgs.push(GUI_SOURCE_PATH);

  execFileSync(cscExe, cscArgs, { cwd: ROOT_DIR, stdio: 'inherit' });

  if (!fs.existsSync(outputPath)) {
    throw new Error(`csc.exe did not produce Single-EXE at ${outputPath}`);
  }

  const exeStat = fs.statSync(outputPath);
  if (exeStat.size < MIN_SINGLE_EXE_BYTES) {
    throw new Error(`Generated Alkamel-Straha.exe is unexpectedly small (${exeStat.size} bytes) — embedded server payload may be missing.`);
  }

  cleanupLegacyDistOutputs(outputPath);
  console.log(`[SINGLE-EXE] Built unified Alkamel-Straha.exe (${(exeStat.size / (1024 * 1024)).toFixed(2)} MB)`);
  return {
    bytes: exeStat.size,
    iconEmbedded: fs.existsSync(MANAGER_ICON_PATH),
    logoEmbedded: fs.existsSync(MANAGER_LOGO_PATH),
    maintenanceEmbedded: fs.existsSync(MAINTENANCE_HTML_PATH)
  };
}

async function buildPortableSingleExeFallback(outputPath) {
  console.log('\n[FALLBACK] Building Single-EXE Alkamel-Straha.exe with embedded portable Node.js bundle (ZERO source build)...');

  if (process.platform !== 'win32') {
    throw new Error('Windows Single-EXE build can only be compiled on Windows.');
  }

  const releaseServerJs = path.join(RELEASE_SOURCE_DIR, 'server.js');
  const releaseWasm = path.join(RELEASE_SOURCE_DIR, 'node_modules', 'sql.js', 'dist', 'sql-wasm.wasm');
  if (!fs.existsSync(releaseServerJs) || !fs.existsSync(releaseWasm)) {
    console.log('[FALLBACK] Running release:build to prepare clean offline production payload...');
    execFileSync(process.execPath, [path.join(ROOT_DIR, 'scripts', 'build-final-release.js')], {
      cwd: ROOT_DIR,
      stdio: 'inherit'
    });
  }

  const portableRoot = path.join(STAGE_DIR, 'portable-root');
  if (fs.existsSync(portableRoot)) fs.rmSync(portableRoot, { recursive: true, force: true });
  fs.mkdirSync(portableRoot, { recursive: true });

  const payloadItems = [
    'server.js',
    'maintenance.html',
    'package.json',
    'assets',
    'config',
    'database',
    'server',
    'lib',
    'public',
    'node_modules'
  ];

  for (const item of payloadItems) {
    const src = path.join(RELEASE_SOURCE_DIR, item);
    const dst = path.join(portableRoot, item);
    if (!fs.existsSync(src)) {
      throw new Error(`Missing required offline release item: ${src}`);
    }
    const stat = fs.statSync(src);
    if (stat.isDirectory()) copyDirRecursive(src, dst);
    else fs.copyFileSync(src, dst);
  }

  const runtimeDir = path.join(portableRoot, 'runtime');
  fs.mkdirSync(runtimeDir, { recursive: true });
  const bundledNodeExe = path.join(runtimeDir, 'node.exe');
  fs.copyFileSync(process.execPath, bundledNodeExe);

  const bundleZipPath = path.join(STAGE_DIR, 'alkamel-portable-bundle.zip');
  if (fs.existsSync(bundleZipPath)) fs.unlinkSync(bundleZipPath);

  console.log('[FALLBACK] Compressing portable Node.js + server bundle into embedded ZIP resource...');
  const psScript = [
    'Add-Type -AssemblyName System.IO.Compression.FileSystem',
    `[System.IO.Compression.ZipFile]::CreateFromDirectory('${portableRoot.replace(/'/g, "''")}', '${bundleZipPath.replace(/'/g, "''")}', [System.IO.Compression.CompressionLevel]::Optimal, $false)`
  ].join('; ');
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], { stdio: 'inherit' });

  const sha256 = await computeFileSha256(bundleZipPath);
  const shaPath = path.join(STAGE_DIR, 'alkamel-engine.sha256');
  fs.writeFileSync(shaPath, sha256, 'utf8');

  const compiled = compileSingleExeWithEmbeddedPayload({
    outputPath,
    payloadFilePath: bundleZipPath,
    payloadResourceName: 'alkamel-portable-bundle.zip',
    sha256FilePath: shaPath
  });

  return {
    mode: 'portable-single-exe',
    singleFileExe: true,
    target: `portable-node${process.versions.node.split('.')[0]}-win-x64`,
    nodeVersion: process.version,
    executableBytes: compiled.bytes,
    embeddedSha256: sha256,
    desktopGuiIncluded: true,
    iconEmbedded: compiled.iconEmbedded,
    logoEmbedded: compiled.logoEmbedded,
    maintenanceEmbedded: compiled.maintenanceEmbedded
  };
}

function writeBuildManifest(manifest) {
  fs.mkdirSync(DIST_DIR, { recursive: true });
  fs.writeFileSync(MANIFEST_PATH, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  console.log(`[MANIFEST] Wrote ${MANIFEST_PATH}`);
}

function appendStepSummary(lines) {
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (!summaryPath) return;
  try {
    fs.appendFileSync(summaryPath, lines.join('\n') + '\n', 'utf8');
  } catch (_err) {
    // Non-fatal
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const meta = getInstalledPkgFetchMeta();

  console.log('============================================================');
  console.log('  استراحة الكامل — Single-EXE Windows x64 Builder');
  console.log('  Output: dist/Alkamel-Straha.exe (All-In-One Single File)');
  console.log('  Policy: NEVER build Node.js base binary from source');
  console.log('============================================================');

  fs.mkdirSync(STAGE_DIR, { recursive: true });

  try {
    if (args.forcePortable) {
      const portable = await buildPortableSingleExeFallback(args.output);
      writeBuildManifest({
        ...portable,
        executable: path.relative(ROOT_DIR, args.output).replace(/\\/g, '/'),
        builtFromSource: false,
        timestamp: new Date().toISOString()
      });
      return;
    }

    const candidates = await discoverAvailablePrebuiltCandidates(meta, args.targets);

    if (args.verifyOnly) {
      if (candidates.length > 0) {
        console.log(`\n[VERIFY OK] ${candidates.length} prebuilt win-x64 target(s) confirmed available: ${candidates.map((c) => `${c.target} (${c.nodeVersion})`).join(', ')}`);
        appendStepSummary([
          '### Single-EXE Prebuilt Binary Verification (استراحة الكامل)',
          `- Verified prebuilt \`@yao-pkg/pkg-fetch\` targets: **${candidates.map((c) => `${c.target} (${c.nodeVersion})`).join(', ')}**`,
          '- Packaging mode: **All-in-One Single File (`Alkamel-Straha.exe`)**',
          '- Source compilation: **Disabled / Blocked**'
        ]);
        return;
      }

      if (args.allowPortableFallback) {
        console.warn('\n[VERIFY WARN] No remote prebuilt pkg-fetch win-x64 binary available; will embed portable Node.js inside Single-EXE Alkamel-Straha.exe.');
        appendStepSummary([
          '### Single-EXE Prebuilt Binary Verification (استراحة الكامل)',
          '- Remote prebuilt `@yao-pkg/pkg-fetch` win-x64 binaries: **Unavailable**',
          '- Fallback mode armed: **All-in-One Single File (`Alkamel-Straha.exe` with embedded Node.js runtime)**'
        ]);
        return;
      }

      console.error('\n[VERIFY FAIL] No prebuilt win-x64 binary found in remote @yao-pkg/pkg-fetch releases (and source builds are disabled).');
      process.exit(1);
    }

    let lastError = null;
    for (const candidate of candidates) {
      try {
        await downloadPrebuiltBinaryToCache(candidate, meta);
        const rawEnginePath = path.join(STAGE_DIR, 'alkamel-engine.exe');
        const engineSize = await runPkgWithAntiSourceBuildGuard(candidate, rawEnginePath);

        if (process.platform !== 'win32' || !findWindowsCscExe()) {
          // Non-Windows host build: output headless pkg engine directly
          fs.mkdirSync(path.dirname(args.output), { recursive: true });
          fs.copyFileSync(rawEnginePath, args.output);
          cleanupLegacyDistOutputs(args.output);
          const manifest = {
            mode: 'pkg-headless',
            singleFileExe: true,
            target: candidate.target,
            nodeVersion: candidate.nodeVersion,
            releaseTag: candidate.releaseTag,
            executable: path.relative(ROOT_DIR, args.output).replace(/\\/g, '/'),
            executableBytes: engineSize,
            desktopGuiIncluded: false,
            builtFromSource: false,
            timestamp: new Date().toISOString()
          };
          writeBuildManifest(manifest);
          return;
        }

        const gzEnginePath = path.join(STAGE_DIR, 'alkamel-engine.exe.gz');
        const shaPath = path.join(STAGE_DIR, 'alkamel-engine.sha256');
        console.log('[SINGLE-EXE] Compressing embedded server engine (GZip level 6 + SHA-256)...');
        const { sha256, gzBytes } = await gzipFileWithSha256(rawEnginePath, gzEnginePath);
        fs.writeFileSync(shaPath, sha256, 'utf8');
        console.log(`[SINGLE-EXE] Compressed engine: ${(engineSize / (1024 * 1024)).toFixed(1)} MB -> ${(gzBytes / (1024 * 1024)).toFixed(1)} MB (SHA256: ${sha256.slice(0, 16)}...)`);

        const compiled = compileSingleExeWithEmbeddedPayload({
          outputPath: args.output,
          payloadFilePath: gzEnginePath,
          payloadResourceName: 'alkamel-engine.exe.gz',
          sha256FilePath: shaPath
        });

        const manifest = {
          mode: 'pkg-single-exe',
          singleFileExe: true,
          target: candidate.target,
          nodeVersion: candidate.nodeVersion,
          releaseTag: candidate.releaseTag,
          executable: path.relative(ROOT_DIR, args.output).replace(/\\/g, '/'),
          executableBytes: compiled.bytes,
          rawEngineBytes: engineSize,
          compressedEngineBytes: gzBytes,
          embeddedSha256: sha256,
          desktopGuiIncluded: true,
          iconEmbedded: compiled.iconEmbedded,
          logoEmbedded: compiled.logoEmbedded,
          maintenanceEmbedded: compiled.maintenanceEmbedded,
          builtFromSource: false,
          timestamp: new Date().toISOString()
        };
        writeBuildManifest(manifest);

        console.log(`\n[SUCCESS] Single-File Alkamel-Straha.exe built (${(compiled.bytes / (1024 * 1024)).toFixed(2)} MB) — 100% self-contained!`);
        appendStepSummary([
          '### Single-EXE Build Result (استراحة الكامل)',
          '- Output File: **`Alkamel-Straha.exe`** (ملف واحد فقط مدمج بالكامل)',
          `- Mode: **Embedded \`@yao-pkg/pkg\` Engine + Native Dark Windows Manager GUI**`,
          `- Verified Prebuilt Target: **\`${candidate.target}\` (${candidate.nodeVersion}, release \`${candidate.releaseTag}\`)**`,
          `- Final Single-EXE Size: **${(compiled.bytes / (1024 * 1024)).toFixed(2)} MB**`,
          '- Built from source: **No**'
        ]);
        return;
      } catch (err) {
        lastError = err;
        console.warn(`[WARN] Prebuilt pkg single-EXE build failed for ${candidate.target}: ${err.message}`);
      }
    }

    if (args.allowPortableFallback) {
      const portable = await buildPortableSingleExeFallback(args.output);
      const manifest = {
        ...portable,
        executable: path.relative(ROOT_DIR, args.output).replace(/\\/g, '/'),
        builtFromSource: false,
        fallbackReason: lastError ? lastError.message : 'No remote prebuilt pkg-fetch win-x64 binary available',
        timestamp: new Date().toISOString()
      };
      writeBuildManifest(manifest);
      console.log(`\n[SUCCESS] Single-File Alkamel-Straha.exe (portable-embedded) built (${(portable.executableBytes / (1024 * 1024)).toFixed(2)} MB)!`);
      appendStepSummary([
        '### Single-EXE Build Result (استراحة الكامل)',
        '- Output File: **`Alkamel-Straha.exe`** (ملف واحد فقط مدمج بالكامل)',
        '- Mode: **Embedded Portable Node.js + Native Dark Windows Manager GUI**',
        `- Final Single-EXE Size: **${(portable.executableBytes / (1024 * 1024)).toFixed(2)} MB**`,
        `- Fallback reason: ${manifest.fallbackReason}`,
        '- Built from source: **No**'
      ]);
      return;
    }

    console.error(`\n[ERROR] Failed to build Single-EXE Alkamel-Straha.exe: ${lastError ? lastError.message : 'No prebuilt win-x64 binaries found.'}`);
    process.exit(1);
  } finally {
    try {
      if (fs.existsSync(STAGE_DIR)) {
        fs.rmSync(STAGE_DIR, { recursive: true, force: true });
      }
    } catch (_e) {
      // Non-fatal
    }
  }
}

main().catch((err) => {
  console.error(`[FATAL] ${err && err.stack ? err.stack : err}`);
  process.exit(1);
});
