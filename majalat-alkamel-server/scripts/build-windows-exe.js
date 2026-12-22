'use strict';

/**
 * Windows x64 Executable Builder for Majalat Al-Kamel (Offline LAN Edition)
 *
 * Guarantees:
 *  1. NEVER triggers "Building base binary from source" in @yao-pkg/pkg.
 *  2. Dynamically inspects installed @yao-pkg/pkg-fetch patches/releases and
 *     verifies remotely (HTTP 200) that a real prebuilt win-x64 binary exists
 *     for Node 22 / Node 20 / Node 24 BEFORE invoking pkg.
 *  3. Pre-downloads the verified prebuilt binary into a local PKG_CACHE_PATH
 *     and monitors pkg stdout/stderr in real time to abort immediately if pkg
 *     ever attempts a source build.
 *  4. When --allow-portable-fallback is enabled and no prebuilt pkg binary is
 *     available (or pkg fails), builds a 100% self-contained Windows x64
 *     portable bundle (bundled node.exe + offline app + native C# launcher
 *     Alkamel-Magazine.exe compiled with built-in .NET Framework csc.exe —
 *     zero Visual Studio required).
 */

const fs = require('fs');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');

const ROOT_DIR = path.resolve(__dirname, '..');
const WORKSPACE_DIR = path.resolve(ROOT_DIR, '..');
const DEFAULT_OUTPUT = path.join(ROOT_DIR, 'dist', 'Alkamel-Straha.exe');
const STRAHA_OUTPUT = path.join(ROOT_DIR, 'dist', 'Alkamel-Straha.exe');
const LEGACY_MANAGER_OUTPUT = path.join(ROOT_DIR, 'dist', 'Alkamel-Magazine.exe');
const DIST_DIR = path.join(ROOT_DIR, 'dist');
const SERVER_ENGINE_OUTPUT = path.join(DIST_DIR, 'Alkamel-Server.exe');
const GUI_SOURCE_PATH = path.join(ROOT_DIR, 'windows-gui', 'AlkamelManager.cs');
const MANAGER_ICON_PATH = path.join(ROOT_DIR, 'assets', 'straha.ico');
const MANAGER_LOGO_PATH = path.join(ROOT_DIR, 'assets', 'straha-logo.png');
const CACHE_DIR = path.join(ROOT_DIR, '.pkg-cache');
const MANIFEST_PATH = path.join(DIST_DIR, 'build-manifest.json');
const PORTABLE_PAYLOAD_DIR = path.join(DIST_DIR, 'portable-payload');
const RELEASE_SOURCE_DIR = path.join(WORKSPACE_DIR, 'majalat-alkamel-release');

// Preferred Node LTS majors for win-x64 (explicitly excludes EOL node18)
const PREFERRED_MAJORS = [22, 20, 24];
const MIN_PREBUILT_BINARY_BYTES = 15 * 1024 * 1024; // 15 MB sanity floor
const MIN_PKG_EXE_BYTES = 15 * 1024 * 1024;
const MIN_LAUNCHER_EXE_BYTES = 4 * 1024;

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
    'User-Agent': 'majalat-alkamel-windows-builder/2.0',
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

  // Try to read exact tag exported by @yao-pkg/pkg-fetch if available
  let exportedTag = minorTag;
  try {
    const placesMod = require(path.join(pkgFetchDir, 'lib-es5', 'places.js'));
    if (placesMod && typeof placesMod.tag === 'string' && placesMod.tag) {
      exportedTag = placesMod.tag;
    }
  } catch (_err) {
    // Fallback to minorTag
  }

  // Group supported Node versions from patches.json by major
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

      // 1. Check live GitHub Releases API first (prefer matching release tag)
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

      // 2. Direct URL probe fallback if GitHub Releases API didn't list it or was rate-limited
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

  // Reuse already downloaded verified file if size matches
  if (fs.existsSync(primaryFilePath)) {
    const stat = fs.statSync(primaryFilePath);
    if (stat.size >= MIN_PREBUILT_BINARY_BYTES && (!candidate.size || stat.size === candidate.size)) {
      console.log(`[CACHE] Reusing verified prebuilt binary: ${primaryFilePath} (${(stat.size / (1024 * 1024)).toFixed(1)} MB)`);
      return primaryFilePath;
    }
  }

  const tmpPath = `${primaryFilePath}.part`;
  if (fs.existsSync(tmpPath)) {
    fs.unlinkSync(tmpPath);
  }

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

  // Also ensure flat PKG_CACHE_PATH compatibility (if PKG_IGNORE_TAG is used)
  const flatPath = path.join(CACHE_DIR, cachedFileName);
  if (!fs.existsSync(flatPath)) {
    try {
      fs.copyFileSync(primaryFilePath, flatPath);
    } catch (_err) {
      // Non-fatal
    }
  }

  // If pkg-fetch expects a secondary tag folder (e.g., v3.6 vs v3.6.10), mirror it
  for (const extraTag of cacheTags.slice(1)) {
    const extraDir = path.join(CACHE_DIR, extraTag);
    const extraFile = path.join(extraDir, cachedFileName);
    if (!fs.existsSync(extraFile)) {
      try {
        fs.mkdirSync(extraDir, { recursive: true });
        fs.copyFileSync(primaryFilePath, extraFile);
      } catch (_err) {
        // Non-fatal
      }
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
  if (fs.existsSync(outputPath)) {
    fs.unlinkSync(outputPath);
  }

  const hostMajor = Number.parseInt(process.versions.node.split('.')[0], 10);
  const pkgArgs = [pkgBin, '.', '--targets', candidate.target, '--output', outputPath];

  // Cross-major bytecode compilation can fail when host Node != target Node
  if (hostMajor !== candidate.major) {
    console.log(`[INFO] Host Node is v${hostMajor}, target is ${candidate.target} -> adding --no-bytecode for clean cross-version packaging.`);
    pkgArgs.push('--no-bytecode', '--public-packages', '*', '--public');
  }

  console.log(`[BUILD] Running @yao-pkg/pkg for target ${candidate.target}...`);

  const env = {
    ...process.env,
    PKG_CACHE_PATH: CACHE_DIR
  };
  delete env.PKG_IGNORE_TAG;

  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, pkgArgs, {
      cwd: ROOT_DIR,
      env,
      stdio: ['ignore', 'pipe', 'pipe']
    });

    let abortedForSourceBuild = false;
    let combinedTail = '';

    const inspectChunk = (chunk, stream) => {
      const text = chunk.toString('utf8');
      stream.write(text);
      combinedTail = (combinedTail + text).slice(-4000);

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
        return reject(new Error(`Generated executable is unexpectedly small (${stat.size} bytes).`));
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

function compileDesktopManagerExe(outputPath) {
  const cscExe = findWindowsCscExe();
  if (!cscExe) {
    return { compiled: false, reason: 'Built-in .NET Framework csc.exe not found on this OS.' };
  }
  if (!fs.existsSync(GUI_SOURCE_PATH)) {
    return { compiled: false, reason: `Desktop GUI source not found at ${GUI_SOURCE_PATH}` };
  }

  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  if (fs.existsSync(outputPath)) {
    fs.unlinkSync(outputPath);
  }

  console.log(`[GUI]   Compiling native dark-mode Windows Manager GUI -> ${outputPath}`);
  const cscArgs = [
    '/nologo',
    '/target:winexe',
    '/platform:x64',
    '/optimize+',
    '/codepage:65001',
    '/utf8output',
    '/r:System.dll',
    '/r:System.Drawing.dll',
    '/r:System.Windows.Forms.dll'
  ];

  if (fs.existsSync(MANAGER_ICON_PATH)) {
    cscArgs.push(`/win32icon:${MANAGER_ICON_PATH}`);
    cscArgs.push(`/resource:${MANAGER_ICON_PATH},straha.ico`);
    console.log(`[GUI]   Embedding Windows icon: ${path.relative(ROOT_DIR, MANAGER_ICON_PATH)}`);
  }
  if (fs.existsSync(MANAGER_LOGO_PATH)) {
    cscArgs.push(`/resource:${MANAGER_LOGO_PATH},straha-logo.png`);
    console.log(`[GUI]   Embedding Manager logo: ${path.relative(ROOT_DIR, MANAGER_LOGO_PATH)}`);
  }

  cscArgs.push(`/out:${outputPath}`);
  cscArgs.push(GUI_SOURCE_PATH);

  execFileSync(cscExe, cscArgs, { cwd: DIST_DIR, stdio: 'inherit' });

  if (!fs.existsSync(outputPath)) {
    throw new Error(`csc.exe did not produce desktop manager at ${outputPath}`);
  }

  const exeStat = fs.statSync(outputPath);
  if (exeStat.size < MIN_LAUNCHER_EXE_BYTES) {
    throw new Error(`Compiled desktop manager EXE is unexpectedly small (${exeStat.size} bytes).`);
  }

  // Ensure both unified Alkamel-Straha.exe and compatibility Alkamel-Magazine.exe exist with the exact same embedded icon & logo
  const outDir = path.dirname(outputPath);
  const brandedStrahaPath = path.join(outDir, 'Alkamel-Straha.exe');
  const legacyMagPath = path.join(outDir, 'Alkamel-Magazine.exe');
  if (path.resolve(outputPath) !== path.resolve(brandedStrahaPath)) {
    fs.copyFileSync(outputPath, brandedStrahaPath);
  }
  if (path.resolve(outputPath) !== path.resolve(legacyMagPath)) {
    fs.copyFileSync(outputPath, legacyMagPath);
  }

  console.log(`[GUI]   Compiled Alkamel-Straha.exe (+ Alkamel-Magazine.exe alias) desktop manager (${(exeStat.size / 1024).toFixed(1)} KB)`);
  return { compiled: true, bytes: exeStat.size, iconEmbedded: fs.existsSync(MANAGER_ICON_PATH), logoEmbedded: fs.existsSync(MANAGER_LOGO_PATH) };
}

function buildPortableLauncherFallback(outputPath) {
  console.log('\n[FALLBACK] Building Portable Windows x64 package (bundled node.exe + dark desktop GUI Alkamel-Magazine.exe, ZERO source build)...');

  if (process.platform !== 'win32') {
    throw new Error('Portable Windows .exe launcher fallback can only be compiled on Windows.');
  }

  // Ensure offline release payload exists (contains ONLY production node_modules + sql-wasm.wasm)
  const releaseServerJs = path.join(RELEASE_SOURCE_DIR, 'server.js');
  const releaseWasm = path.join(RELEASE_SOURCE_DIR, 'node_modules', 'sql.js', 'dist', 'sql-wasm.wasm');
  if (!fs.existsSync(releaseServerJs) || !fs.existsSync(releaseWasm)) {
    console.log('[FALLBACK] Running release:build to prepare clean production payload...');
    execFileSync(process.execPath, [path.join(ROOT_DIR, 'scripts', 'build-final-release.js')], {
      cwd: ROOT_DIR,
      stdio: 'inherit'
    });
  }

  if (fs.existsSync(PORTABLE_PAYLOAD_DIR)) {
    fs.rmSync(PORTABLE_PAYLOAD_DIR, { recursive: true, force: true });
  }
  fs.mkdirSync(PORTABLE_PAYLOAD_DIR, { recursive: true });

  // Copy core app runtime directories & files from the clean offline release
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
    const dst = path.join(PORTABLE_PAYLOAD_DIR, item);
    if (!fs.existsSync(src)) {
      throw new Error(`Missing required portable release item: ${src}`);
    }
    const stat = fs.statSync(src);
    if (stat.isDirectory()) {
      copyDirRecursive(src, dst);
    } else {
      fs.copyFileSync(src, dst);
    }
  }

  // Bundle the runner's official Windows x64 node.exe
  const runtimeDir = path.join(PORTABLE_PAYLOAD_DIR, 'runtime');
  fs.mkdirSync(runtimeDir, { recursive: true });
  const bundledNodeExe = path.join(runtimeDir, 'node.exe');
  fs.copyFileSync(process.execPath, bundledNodeExe);
  const nodeStat = fs.statSync(bundledNodeExe);
  console.log(`[FALLBACK] Bundled portable runtime\\node.exe (${(nodeStat.size / (1024 * 1024)).toFixed(1)} MB)`);

  const guiResult = compileDesktopManagerExe(outputPath);
  if (!guiResult.compiled) {
    throw new Error(guiResult.reason || 'Failed to compile Windows desktop manager GUI.');
  }

  // Keep Alkamel-Straha.exe & Alkamel-Magazine.exe paired right next to server.js and runtime\node.exe inside portable-payload too
  fs.copyFileSync(outputPath, path.join(PORTABLE_PAYLOAD_DIR, 'Alkamel-Straha.exe'));
  fs.copyFileSync(outputPath, path.join(PORTABLE_PAYLOAD_DIR, 'Alkamel-Magazine.exe'));
  if (!fs.existsSync(path.join(PORTABLE_PAYLOAD_DIR, 'server.js')) || !fs.existsSync(bundledNodeExe)) {
    throw new Error('Portable payload verification failed: missing server.js or runtime\\node.exe beside Alkamel-Straha.exe.');
  }

  return {
    mode: 'portable-launcher',
    target: `portable-node${process.versions.node.split('.')[0]}-win-x64`,
    nodeVersion: process.version,
    executableBytes: guiResult.bytes,
    portableRuntimeBytes: nodeStat.size,
    desktopGuiIncluded: true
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
  console.log('  Alkamel Straha (استراحة الكامل) - Windows x64 EXE Builder');
  console.log('  Policy: NEVER build Node.js base binary from source');
  console.log('============================================================');

  if (args.forcePortable) {
    const portable = buildPortableLauncherFallback(args.output);
    writeBuildManifest({
      ...portable,
      executable: path.relative(ROOT_DIR, args.output).replace(/\\/g, '/'),
      portablePayloadDir: path.relative(ROOT_DIR, PORTABLE_PAYLOAD_DIR).replace(/\\/g, '/'),
      builtFromSource: false,
      portableRuntimeIncluded: true,
      timestamp: new Date().toISOString()
    });
    return;
  }

  const candidates = await discoverAvailablePrebuiltCandidates(meta, args.targets);

  if (args.verifyOnly) {
    if (candidates.length > 0) {
      console.log(`\n[VERIFY OK] ${candidates.length} prebuilt win-x64 target(s) confirmed available: ${candidates.map((c) => `${c.target} (${c.nodeVersion})`).join(', ')}`);
      appendStepSummary([
        '### Windows EXE Prebuilt Binary Verification',
        `- Verified prebuilt \`@yao-pkg/pkg-fetch\` targets: **${candidates.map((c) => `${c.target} (${c.nodeVersion})`).join(', ')}**`,
        '- Source compilation: **Disabled / Blocked**'
      ]);
      return;
    }

    if (args.allowPortableFallback) {
      console.warn('\n[VERIFY WARN] No remote prebuilt pkg-fetch win-x64 binary available; build step will use Portable Node.js + native launcher fallback (zero source build).');
      appendStepSummary([
        '### Windows EXE Prebuilt Binary Verification',
        '- Remote prebuilt `@yao-pkg/pkg-fetch` win-x64 binaries: **Unavailable**',
        '- Fallback mode armed: **Portable Node.js + native Windows x64 launcher EXE (zero source build)**'
      ]);
      return;
    }

    console.error('\n[VERIFY FAIL] No prebuilt win-x64 binary found in remote @yao-pkg/pkg-fetch releases (and source builds are disabled).');
    process.exit(1);
  }

  // Try each verified prebuilt candidate with @yao-pkg/pkg (never compiling from source)
  let lastError = null;
  for (const candidate of candidates) {
    try {
      await downloadPrebuiltBinaryToCache(candidate, meta);
      const guiAvailable = process.platform === 'win32' && Boolean(findWindowsCscExe()) && fs.existsSync(GUI_SOURCE_PATH);
      const pkgTargetOutput = guiAvailable ? SERVER_ENGINE_OUTPUT : args.output;
      const engineSize = await runPkgWithAntiSourceBuildGuard(candidate, pkgTargetOutput);

      let desktopGuiIncluded = false;
      let finalExeBytes = engineSize;
      if (guiAvailable) {
        const guiRes = compileDesktopManagerExe(args.output);
        if (guiRes.compiled) {
          desktopGuiIncluded = true;
          finalExeBytes = guiRes.bytes;
          // Ensure Alkamel-Server.exe sits in the exact same output folder as Alkamel-Magazine.exe
          const pairedServerDest = path.join(path.dirname(args.output), 'Alkamel-Server.exe');
          if (path.resolve(pkgTargetOutput) !== path.resolve(pairedServerDest)) {
            fs.copyFileSync(pkgTargetOutput, pairedServerDest);
          }
          if (!fs.existsSync(pairedServerDest) || fs.statSync(pairedServerDest).size < MIN_PKG_EXE_BYTES) {
            throw new Error(`Paired server engine missing or invalid beside GUI: ${pairedServerDest}`);
          }
        } else {
          fs.copyFileSync(pkgTargetOutput, args.output);
        }
      }

      const manifest = {
        mode: 'pkg',
        target: candidate.target,
        nodeVersion: candidate.nodeVersion,
        releaseTag: candidate.releaseTag,
        executable: path.relative(ROOT_DIR, args.output).replace(/\\/g, '/'),
        executableBytes: finalExeBytes,
        serverEngine: desktopGuiIncluded ? path.relative(ROOT_DIR, SERVER_ENGINE_OUTPUT).replace(/\\/g, '/') : null,
        serverEngineBytes: engineSize,
        desktopGuiIncluded,
        builtFromSource: false,
        portableRuntimeIncluded: false,
        timestamp: new Date().toISOString()
      };
      writeBuildManifest(manifest);
      console.log(`\n[SUCCESS] Unified Alkamel-Straha.exe built with verified prebuilt ${candidate.target} (GUI: ${desktopGuiIncluded ? 'Yes' : 'No'}, Engine: ${(engineSize / (1024 * 1024)).toFixed(1)} MB)`);
      appendStepSummary([
        '### Windows EXE Build Result (استراحة الكامل)',
        `- Mode: **Standalone \`@yao-pkg/pkg\` Engine + Native Dark Windows Manager GUI (\`Alkamel-Straha.exe\`)**`,
        `- Verified Prebuilt Target: **\`${candidate.target}\` (${candidate.nodeVersion}, release \`${candidate.releaseTag}\`)**`,
        `- Engine Size: **${(engineSize / (1024 * 1024)).toFixed(1)} MB** | Desktop Manager GUI: **${desktopGuiIncluded ? 'Included' : 'Headless'}**`,
        '- Built from source: **No**'
      ]);
      return;
    } catch (err) {
      lastError = err;
      console.warn(`[WARN] Prebuilt pkg build failed for ${candidate.target}: ${err.message}`);
    }
  }

  // Portable fallback if allowed
  if (args.allowPortableFallback) {
    const portable = buildPortableLauncherFallback(args.output);
    const manifest = {
      ...portable,
      executable: path.relative(ROOT_DIR, args.output).replace(/\\/g, '/'),
      portablePayloadDir: path.relative(ROOT_DIR, PORTABLE_PAYLOAD_DIR).replace(/\\/g, '/'),
      builtFromSource: false,
      portableRuntimeIncluded: true,
      fallbackReason: lastError ? lastError.message : 'No remote prebuilt pkg-fetch win-x64 binary available',
      timestamp: new Date().toISOString()
    };
    writeBuildManifest(manifest);
    console.log('\n[SUCCESS] Portable Windows x64 Alkamel-Magazine.exe launcher + bundled Node runtime ready.');
    appendStepSummary([
      '### Windows EXE Build Result',
      '- Mode: **Portable Windows x64 (`Alkamel-Magazine.exe` launcher + bundled `runtime/node.exe`)**',
      `- Fallback reason: ${manifest.fallbackReason}`,
      '- Built from source: **No**'
    ]);
    return;
  }

  console.error(`\n[ERROR] Failed to build Alkamel-Magazine.exe with prebuilt binaries: ${lastError ? lastError.message : 'No prebuilt win-x64 binaries found.'}`);
  console.error('[HINT] Re-run with --allow-portable-fallback to build the portable Node.js + native launcher Windows package without source compilation.');
  process.exit(1);
}

main().catch((err) => {
  console.error(`[FATAL] ${err && err.stack ? err.stack : err}`);
  process.exit(1);
});
