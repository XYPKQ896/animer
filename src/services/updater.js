import { execFileSync, spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fetchWithTimeout, isHttpUrl } from '../utils/http.js';
import { assertSafeUpstreamUrl } from '../utils/ssrf.js';

/**
 * Compares two semantic version strings (e.g. "v1.3.0" vs "1.2.10").
 * Returns 1 if a > b, -1 if a < b, 0 if equal.
 */
export function compareSemver(a = '0.0.0', b = '0.0.0') {
  const parse = (v) => {
    const clean = String(v || '').trim().replace(/^v/i, '');
    const [mainPart, prePart = ''] = clean.split('-', 2);
    const nums = mainPart.split('.').map((n) => parseInt(n, 10) || 0);
    while (nums.length < 3) nums.push(0);
    return { nums: nums.slice(0, 3), pre: prePart };
  };
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i++) {
    if (pa.nums[i] !== pb.nums[i]) return pa.nums[i] > pb.nums[i] ? 1 : -1;
  }
  if (!pa.pre && pb.pre) return 1;
  if (pa.pre && !pb.pre) return -1;
  if (pa.pre === pb.pre) return 0;
  return pa.pre > pb.pre ? 1 : -1;
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function shellQuote(str) {
  return `'${String(str).replace(/'/g, `'\\''`)}'`;
}

function detectInstallMode(config) {
  if (config.appBundlePath && fs.existsSync(config.appBundlePath)) {
    return {
      mode: 'macos-app',
      bundlePath: config.appBundlePath,
      appDir: path.join(config.appBundlePath, 'Contents', 'Resources', 'app'),
    };
  }
  // Also auto-detect if running directly inside *.app/Contents/Resources/app
  const marker = `${path.sep}Contents${path.sep}Resources${path.sep}app`;
  const idx = config.rootDir.indexOf(marker);
  if (idx > 0) {
    const bundlePath = config.rootDir.slice(0, idx);
    if (bundlePath.endsWith('.app') && fs.existsSync(bundlePath)) {
      return {
        mode: 'macos-app',
        bundlePath,
        appDir: config.rootDir,
      };
    }
  }
  return {
    mode: 'portable-dir',
    bundlePath: '',
    appDir: config.rootDir,
  };
}

function applyMirrorPrefix(url, mirrorPrefix) {
  const prefix = String(mirrorPrefix || '').trim();
  if (!prefix || !url) return url;
  if (!/^https:\/\/(github\.com|objects\.githubusercontent\.com|release-assets\.githubusercontent\.com)\//i.test(url)) {
    return url;
  }
  const normalized = prefix.endsWith('/') ? prefix : `${prefix}/`;
  return `${normalized}${url}`;
}

/**
 * Builds swiftc CLI arguments for recompiling the native macOS shell.
 *
 * @param {string} swiftSourcePath
 * @param {string} outputBinaryPath
 * @param {string} [arch]
 * @returns {string[]}
 */
export function buildSwiftcArgs(swiftSourcePath, outputBinaryPath, arch = process.arch) {
  const swiftArch = arch === 'x64' || arch === 'x86_64' ? 'x86_64' : 'arm64';
  return [
    '-O',
    '-target',
    `${swiftArch}-apple-macosx13.0`,
    '-framework',
    'Cocoa',
    '-framework',
    'WebKit',
    '-framework',
    'UserNotifications',
    swiftSourcePath,
    '-o',
    outputBinaryPath,
  ];
}

/**
 * Parses `codesign -dvv` stderr output into a normalized signature descriptor.
 *
 * @param {string} [output]
 * @returns {import('../types/animer.d.ts').AppCodeSignInfo}
 */
export function parseCodesignInfo(output = '') {
  const text = String(output || '');
  if (!text.trim() || /code object is not signed at all/i.test(text)) {
    return {
      signed: false,
      signatureType: 'unsigned',
      isAdHoc: false,
      isFormalSigned: false,
      authority: '',
      teamIdentifier: '',
      hasHardenedRuntime: false,
    };
  }

  const authorities = [];
  for (const m of text.matchAll(/^Authority=(.+)$/gm)) {
    const val = m[1].trim();
    if (val && val !== '(unavailable)') {
      authorities.push(val);
    }
  }
  const primaryAuthority = authorities[0] || '';
  const teamMatch = /^TeamIdentifier=(.+)$/m.exec(text);
  const rawTeam = teamMatch ? teamMatch[1].trim() : '';
  const teamIdentifier = rawTeam && !/^not set$/i.test(rawTeam) ? rawTeam : '';

  const isAdHoc =
    /^Signature=adhoc$/im.test(text) ||
    /^CodeDirectory\b[^\n]*flags=[^\n]*\badhoc\b/im.test(text);
  const hasHardenedRuntime = /^CodeDirectory\b[^\n]*flags=[^\n]*\bruntime\b/im.test(text);
  const hasSignatureSize = /^Signature size=\d+/im.test(text);

  if (isAdHoc) {
    return {
      signed: true,
      signatureType: 'adhoc',
      isAdHoc: true,
      isFormalSigned: false,
      authority: '',
      teamIdentifier,
      hasHardenedRuntime,
    };
  }

  const isFormalSigned = Boolean(primaryAuthority || teamIdentifier || hasSignatureSize);
  if (isFormalSigned) {
    const isDeveloperId = /^Developer ID Application:/i.test(primaryAuthority);
    return {
      signed: true,
      signatureType: isDeveloperId ? 'developer-id' : 'formal',
      isAdHoc: false,
      isFormalSigned: true,
      authority: primaryAuthority,
      teamIdentifier,
      hasHardenedRuntime,
    };
  }

  return {
    signed: false,
    signatureType: 'unknown',
    isAdHoc: false,
    isFormalSigned: false,
    authority: '',
    teamIdentifier: '',
    hasHardenedRuntime,
  };
}

/**
 * Detects the code-signing posture of an installed macOS `.app` bundle.
 *
 * @param {string} bundlePath
 * @param {{ platform?: string, spawnSyncFn?: typeof spawnSync }} [opts]
 * @returns {import('../types/animer.d.ts').AppCodeSignInfo}
 */
export function detectMacAppSignature(
  bundlePath,
  { platform = process.platform, spawnSyncFn = spawnSync } = {}
) {
  /** @type {import('../types/animer.d.ts').AppCodeSignInfo} */
  const unavailable = {
    signed: false,
    signatureType: 'unavailable',
    isAdHoc: false,
    isFormalSigned: false,
    authority: '',
    teamIdentifier: '',
    hasHardenedRuntime: false,
  };
  if (platform !== 'darwin' || !bundlePath || !fs.existsSync(bundlePath)) {
    return unavailable;
  }
  try {
    const res = spawnSyncFn('codesign', ['-dvv', bundlePath], {
      encoding: 'utf8',
      timeout: 5000,
    });
    if (res?.error) return unavailable;
    const combined = `${res?.stdout || ''}\n${res?.stderr || ''}`;
    return parseCodesignInfo(combined);
  } catch {
    return unavailable;
  }
}

/**
 * Selects the optimal update package (lightweight delta vs architecture-matched full bundle).
 *
 * @param {{ manifest?: Record<string, any> | null, releaseAssets?: any[], localSwiftSha?: string, arch?: string, installMode?: string, mirrorPrefix?: string, isFormalSigned?: boolean }} [opts]
 * @returns {import('../types/animer.d.ts').UpdateSelectionResult}
 */
export function selectBestUpdatePackage({
  manifest = null,
  releaseAssets = [],
  localSwiftSha = '',
  arch = process.arch,
  installMode = 'macos-app',
  mirrorPrefix = '',
  isFormalSigned = false,
} = {}) {
  const targetArch = arch === 'x64' || arch === 'x86_64' ? 'x64' : 'arm64';
  const list = Array.isArray(releaseAssets) ? releaseAssets : [];
  const cleanHex = (val) => {
    const s = String(val || '').trim().toLowerCase();
    return /^[a-f0-9]{64}$/.test(s) ? s : '';
  };
  const assetDigest = (asset) => {
    const m = /^sha256:([a-f0-9]{64})$/i.exec(String(asset?.digest || '').trim());
    return m ? m[1].toLowerCase() : '';
  };

  // 1. Resolve full package matching target CPU architecture (arm64 vs x64)
  let fullUrl = '';
  let fullName = '';
  let fullSize = 0;
  let fullSha = '';

  if (manifest && typeof manifest === 'object') {
    if (targetArch === 'x64' && (manifest.x64AppZipUrl || manifest.x64DmgUrl)) {
      fullUrl = manifest.x64AppZipUrl || manifest.x64DmgUrl || '';
      fullName = manifest.x64AssetName || (fullUrl ? path.basename(new URL(fullUrl).pathname) : '');
      fullSize = Number(manifest.x64Size || 0);
      fullSha = cleanHex(manifest.x64Sha256);
    } else if (manifest.appZipUrl || manifest.dmgUrl || manifest.hotPatchUrl || manifest.url) {
      fullUrl = manifest.appZipUrl || manifest.dmgUrl || manifest.hotPatchUrl || manifest.url || '';
      fullName = manifest.assetName || (fullUrl ? path.basename(new URL(fullUrl).pathname) : '');
      fullSize = Number(manifest.size || 0);
      fullSha = cleanHex(manifest.sha256);
    }
  }

  if (!fullUrl && list.length > 0) {
    const nonDeltaAssets = list.filter((a) => !/-delta\.zip$/i.test(String(a?.name || '')));
    const bestFull = pickBestReleaseAsset(nonDeltaAssets, targetArch);
    if (bestFull) {
      fullUrl = bestFull.url;
      fullName = bestFull.name;
      fullSize = bestFull.size;
      const raw = list.find((a) => a?.name === bestFull.name);
      fullSha = assetDigest(raw);
      if (!fullSha && manifest) {
        if (targetArch === 'x64' && (!manifest.x64AssetName || manifest.x64AssetName === fullName)) {
          fullSha = cleanHex(manifest.x64Sha256);
        } else if (!manifest.assetName || manifest.assetName === fullName) {
          fullSha = cleanHex(manifest.sha256);
        }
      }
    }
  }

  // 2. Resolve lightweight delta hot-update package (~650 KB: src/ + public/ + sources/ + assets/)
  let deltaUrl = '';
  let deltaName = '';
  let deltaSize = 0;
  let deltaSha = '';

  if (manifest?.deltaUrl) {
    deltaUrl = manifest.deltaUrl;
    deltaName = manifest.deltaAssetName || (deltaUrl ? path.basename(new URL(deltaUrl).pathname) : '');
    deltaSize = Number(manifest.deltaSize || 0);
    deltaSha = cleanHex(manifest.deltaSha256);
  }
  if (!deltaUrl && list.length > 0) {
    const deltaAsset = list.find((a) => /-delta\.zip$/i.test(String(a?.name || '')));
    if (deltaAsset) {
      deltaUrl = deltaAsset.browser_download_url || deltaAsset.url || '';
      deltaName = String(deltaAsset.name || '');
      deltaSize = Number(deltaAsset.size || 0);
      deltaSha = assetDigest(deltaAsset) || cleanHex(manifest?.deltaSha256);
    }
  }

  const cleanLocalSwift = cleanHex(localSwiftSha);
  const cleanRemoteSwift = cleanHex(manifest?.swiftSha256);
  const swiftChanged = Boolean(cleanLocalSwift && cleanRemoteSwift && cleanLocalSwift !== cleanRemoteSwift);
  const formalSignatureBlocked = installMode === 'macos-app' && Boolean(isFormalSigned);
  const deltaEligible = Boolean(
    deltaUrl &&
      !formalSignatureBlocked &&
      (installMode === 'portable-dir' ||
        (cleanLocalSwift && cleanRemoteSwift && cleanLocalSwift === cleanRemoteSwift))
  );

  const finalFullUrl = applyMirrorPrefix(fullUrl, mirrorPrefix);
  const finalDeltaUrl = applyMirrorPrefix(deltaUrl, mirrorPrefix);
  const useDelta = deltaEligible && Boolean(finalDeltaUrl);

  return {
    updateKind: useDelta ? 'delta' : 'full',
    downloadUrl: useDelta ? finalDeltaUrl : finalFullUrl,
    assetName: useDelta ? deltaName : fullName,
    assetSize: useDelta ? deltaSize : fullSize,
    sha256: useDelta ? deltaSha : fullSha,
    fullDownloadUrl: finalFullUrl,
    fullAssetName: fullName,
    fullAssetSize: fullSize,
    fullSha256: fullSha,
    deltaAvailable: Boolean(finalDeltaUrl),
    deltaEligible: useDelta,
    swiftChanged,
    formalSigned: formalSignatureBlocked,
    deltaBlockedReason: formalSignatureBlocked
      ? 'formal-signature'
      : swiftChanged
        ? 'swift-changed'
        : '',
    arch: targetArch,
  };
}

function pickBestReleaseAsset(assets = [], arch = process.arch) {
  const list = Array.isArray(assets) ? assets : [];
  const preferArch = arch === 'arm64' ? /arm64|aarch64/i : /x64|x86_64|intel/i;

  const scoreAsset = (a) => {
    const name = String(a?.name || '');
    const url = String(a?.browser_download_url || a?.url || '');
    if (!url) return -1;
    let score = 0;
    if (/\.app\.zip$/i.test(name)) score += 100;
    else if (/\.dmg$/i.test(name)) score += 85;
    else if (/animer.*\.zip$/i.test(name)) score += 70;
    else if (/\.zip$/i.test(name)) score += 50;
    else return -1;

    if (preferArch.test(name)) score += 20;
    if (/macos|darwin/i.test(name)) score += 10;
    return score;
  };

  let best = null;
  let bestScore = -1;
  for (const a of list) {
    const s = scoreAsset(a);
    if (s > bestScore) {
      bestScore = s;
      best = a;
    }
  }
  if (!best) return null;
  const name = String(best.name || '');
  return {
    name,
    url: best.browser_download_url || best.url,
    size: Number(best.size || 0),
    kind: /\.dmg$/i.test(name) ? 'dmg' : /\.app\.zip$/i.test(name) ? 'app-zip' : 'source-zip',
  };
}

function extractArchive(archivePath, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  const lower = archivePath.toLowerCase();

  if (lower.endsWith('.dmg')) {
    if (process.platform !== 'darwin') {
      throw new Error('DMG 镜像解压仅支持在 macOS 上执行');
    }
    const mountDir = path.join(destDir, '_dmg_mount');
    fs.mkdirSync(mountDir, { recursive: true });
    try {
      execFileSync('hdiutil', ['attach', archivePath, '-nobrowse', '-readonly', '-mountpoint', mountDir], {
        stdio: 'pipe',
      });
      const appInDmg = path.join(mountDir, 'Animer.app');
      if (!fs.existsSync(appInDmg)) {
        throw new Error('DMG 镜像内未找到 Animer.app');
      }
      const targetApp = path.join(destDir, 'Animer.app');
      execFileSync('ditto', [appInDmg, targetApp], { stdio: 'pipe' });
    } finally {
      try {
        execFileSync('hdiutil', ['detach', mountDir, '-force'], { stdio: 'pipe' });
      } catch {
        // ignore unmount errors
      }
    }
    return;
  }

  if (lower.endsWith('.zip')) {
    if (process.platform === 'darwin') {
      execFileSync('ditto', ['-xk', archivePath, destDir], { stdio: 'pipe' });
      return;
    }
    // Cross-platform fallback for Linux tests & dev environments
    try {
      execFileSync('unzip', ['-q', '-o', archivePath, '-d', destDir], { stdio: 'pipe' });
    } catch {
      execFileSync(
        'python3',
        ['-c', 'import sys,zipfile; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])', archivePath, destDir],
        { stdio: 'pipe' }
      );
    }
    return;
  }

  throw new Error('不支持的更新包格式，请提供 .zip 或 .dmg 文件');
}

function findExtractedPayload(extractDir) {
  // 1. Prebuilt Animer.app directly or 1-level deep
  const directApp = path.join(extractDir, 'Animer.app');
  if (fs.existsSync(path.join(directApp, 'Contents', 'MacOS', 'Animer'))) {
    const pkgFile = path.join(directApp, 'Contents', 'Resources', 'app', 'package.json');
    const ver = fs.existsSync(pkgFile) ? JSON.parse(fs.readFileSync(pkgFile, 'utf8')).version : '';
    return { kind: 'macos-app', path: directApp, version: ver };
  }

  const entries = fs.readdirSync(extractDir).filter((n) => !n.startsWith('.') && n !== '__MACOSX');
  for (const name of entries) {
    const p = path.join(extractDir, name);
    if (!fs.statSync(p).isDirectory()) continue;
    const nestedApp = path.join(p, 'Animer.app');
    if (fs.existsSync(path.join(nestedApp, 'Contents', 'MacOS', 'Animer'))) {
      const pkgFile = path.join(nestedApp, 'Contents', 'Resources', 'app', 'package.json');
      const ver = fs.existsSync(pkgFile) ? JSON.parse(fs.readFileSync(pkgFile, 'utf8')).version : '';
      return { kind: 'macos-app', path: nestedApp, version: ver };
    }
  }

  // 2. Source / hot-patch directory containing src/server.js + public/index.html + package.json
  const candidates = [extractDir, ...entries.map((n) => path.join(extractDir, n))];
  for (const dir of candidates) {
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) continue;
    if (
      fs.existsSync(path.join(dir, 'src', 'server.js')) &&
      fs.existsSync(path.join(dir, 'public', 'index.html')) &&
      fs.existsSync(path.join(dir, 'package.json'))
    ) {
      const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
      return { kind: 'source-tree', path: dir, version: pkg.version || '' };
    }
  }

  throw new Error('更新包内容校验失败：未找到有效的 Animer.app 或 Animer 核心程序文件');
}

function stageNewMacAppFromSource(currentBundlePath, sourceTreeDir, stageRoot) {
  const stagedApp = path.join(stageRoot, 'Animer.app');
  if (process.platform === 'darwin') {
    execFileSync('ditto', [currentBundlePath, stagedApp], { stdio: 'pipe' });
  } else {
    fs.cpSync(currentBundlePath, stagedApp, { recursive: true });
  }

  const appRes = path.join(stagedApp, 'Contents', 'Resources', 'app');
  fs.mkdirSync(appRes, { recursive: true });

  for (const item of ['src', 'public', 'sources', 'package.json', '.swift-sha256']) {
    const srcItem = path.join(sourceTreeDir, item);
    if (!fs.existsSync(srcItem)) continue;
    const dstItem = path.join(appRes, item);
    fs.rmSync(dstItem, { recursive: true, force: true });
    fs.cpSync(srcItem, dstItem, { recursive: true });
  }

  // Merge assets/ per top-level entry so slimmed delta packages (only runtime assets like
  // assets/shaders/) update those entries without deleting existing assets/demo/ or assets/icon/.
  const srcAssets = path.join(sourceTreeDir, 'assets');
  if (fs.existsSync(srcAssets) && fs.statSync(srcAssets).isDirectory()) {
    const dstAssets = path.join(appRes, 'assets');
    fs.mkdirSync(dstAssets, { recursive: true });
    for (const entry of fs.readdirSync(srcAssets)) {
      if (entry === '.DS_Store') continue;
      const srcEntry = path.join(srcAssets, entry);
      const dstEntry = path.join(dstAssets, entry);
      fs.rmSync(dstEntry, { recursive: true, force: true });
      fs.cpSync(srcEntry, dstEntry, { recursive: true });
    }
  }

  // Update Info.plist version string if package.json version changed
  const pkgPath = path.join(sourceTreeDir, 'package.json');
  const plistPath = path.join(stagedApp, 'Contents', 'Info.plist');
  if (fs.existsSync(pkgPath) && fs.existsSync(plistPath)) {
    const newVer = JSON.parse(fs.readFileSync(pkgPath, 'utf8')).version || '';
    if (newVer) {
      let plist = fs.readFileSync(plistPath, 'utf8');
      plist = plist.replace(
        /(<key>CFBundleShortVersionString<\/key>\s*<string>)[^<]*(<\/string>)/,
        `$1${newVer}$2`
      );
      plist = plist.replace(
        /(<key>CFBundleVersion<\/key>\s*<string>)[^<]*(<\/string>)/,
        `$1${newVer}$2`
      );
      fs.writeFileSync(plistPath, plist, 'utf8');
    }
  }

  // On macOS, if Swift shell changed and swiftc is available, recompile Contents/MacOS/Animer too!
  const newSwift = path.join(sourceTreeDir, 'macos', 'AnimerApp.swift');
  const hashFile = path.join(appRes, '.swift-sha256');
  if (process.platform === 'darwin' && fs.existsSync(newSwift)) {
    const newHash = sha256File(newSwift);
    const oldHash = fs.existsSync(hashFile) ? fs.readFileSync(hashFile, 'utf8').trim() : '';
    if (newHash !== oldHash) {
      try {
        const swiftcArgs = buildSwiftcArgs(
          newSwift,
          path.join(stagedApp, 'Contents', 'MacOS', 'Animer'),
          process.arch
        );
        execFileSync('swiftc', swiftcArgs, { stdio: 'pipe' });
        fs.writeFileSync(hashFile, `${newHash}\n`, 'utf8');
      } catch {
        // Keep existing native shell binary if swiftc is not installed; JS/UI update still succeeds!
      }
    }
  }

  // On macOS, regenerate AppIcon.icns if the source update includes assets/icon/Animer-1024.png
  const newIconPng = path.join(sourceTreeDir, 'assets', 'icon', 'Animer-1024.png');
  if (process.platform === 'darwin' && fs.existsSync(newIconPng)) {
    const iconTmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'animer-iconset-'));
    const iconsetDir = path.join(iconTmpRoot, 'AppIcon.iconset');
    fs.mkdirSync(iconsetDir, { recursive: true });
    try {
      for (const sz of [16, 32, 128, 256, 512]) {
        execFileSync('sips', ['-z', String(sz), String(sz), newIconPng, '--out', path.join(iconsetDir, `icon_${sz}x${sz}.png`)], { stdio: 'ignore' });
        const sz2 = sz * 2;
        execFileSync('sips', ['-z', String(sz2), String(sz2), newIconPng, '--out', path.join(iconsetDir, `icon_${sz}x${sz}@2x.png`)], { stdio: 'ignore' });
      }
      execFileSync('iconutil', ['-c', 'icns', iconsetDir, '-o', path.join(stagedApp, 'Contents', 'Resources', 'AppIcon.icns')], { stdio: 'ignore' });
    } catch {
      // preserve existing AppIcon.icns if sips/iconutil unavailable
    } finally {
      fs.rmSync(iconTmpRoot, { recursive: true, force: true });
    }
  }

  if (process.platform === 'darwin') {
    try {
      execFileSync('xattr', ['-cr', stagedApp], { stdio: 'ignore' });
      execFileSync('codesign', ['--force', '--deep', '--sign', '-', stagedApp], { stdio: 'ignore' });
    } catch {
      // ignore codesign warnings
    }
  }

  return stagedApp;
}

/**
 * Creates the in-app self-updater service supporting GitHub Releases, custom manifests,
 * delta hot-updates, formal-signature preservation, and rollback-safe bundle swaps.
 *
 * @param {import('../types/animer.d.ts').AnimerConfig} config
 * @param {import('../types/animer.d.ts').AnimerStore} store
 * @returns {import('../types/animer.d.ts').UpdaterService}
 */
export function createUpdaterService(config, store) {
  const installInfo = detectInstallMode(config);

  function detectCurrentSignature() {
    if (installInfo.mode !== 'macos-app') {
      return {
        signed: false,
        signatureType: 'unavailable',
        isAdHoc: false,
        isFormalSigned: false,
        authority: '',
        teamIdentifier: '',
        hasHardenedRuntime: false,
      };
    }
    if (typeof config?.detectAppSignature === 'function') {
      return config.detectAppSignature(installInfo.bundlePath);
    }
    return detectMacAppSignature(installInfo.bundlePath);
  }

  const initialSig = detectCurrentSignature();

  let state = {
    status: 'idle', // idle | checking | available | up_to_date | downloading | staging | ready | applying | error
    currentVersion: config.version,
    installMode: installInfo.mode,
    bundlePath: installInfo.bundlePath,
    signatureType: initialSig.signatureType,
    isFormalSigned: Boolean(initialSig.isFormalSigned),
    latest: null,
    progress: 0,
    downloadedBytes: 0,
    totalBytes: 0,
    message: '',
    error: '',
    lastCheckedAt: null,
    stagedUpdate: null, // { workDir, kind, stagedPath, version, sourceLabel }
  };

  function getStatus() {
    return {
      status: state.status,
      currentVersion: state.currentVersion,
      installMode: state.installMode,
      bundlePath: state.bundlePath,
      signatureType: state.signatureType,
      isFormalSigned: Boolean(state.isFormalSigned),
      latest: state.latest,
      progress: state.progress,
      downloadedBytes: state.downloadedBytes,
      totalBytes: state.totalBytes,
      message: state.message,
      error: state.error,
      lastCheckedAt: state.lastCheckedAt,
      stagedReady: Boolean(state.stagedUpdate),
      stagedVersion: state.stagedUpdate?.version || '',
      stagedSource: state.stagedUpdate?.sourceLabel || '',
      stagedSha256Verified: Boolean(state.stagedUpdate?.sha256Verified),
    };
  }

  function cleanupStaged() {
    if (state.stagedUpdate?.workDir && fs.existsSync(state.stagedUpdate.workDir)) {
      fs.rmSync(state.stagedUpdate.workDir, { recursive: true, force: true });
    }
    state.stagedUpdate = null;
  }

  async function checkForUpdates(overrides = {}) {
    const settings = store.getSettings();
    const manifestUrl = String(overrides.manifestUrl ?? settings.updateManifestUrl ?? '').trim();
    const repo = String(overrides.repo ?? settings.updateRepo ?? 'XYPKQ896/animer').trim();
    const mirrorPrefix = String(overrides.mirrorPrefix ?? settings.updateMirrorPrefix ?? '').trim();

    state.status = 'checking';
    state.error = '';
    state.message = '正在检查新版本…';

    try {
      let latestInfo = null;

      const ssrfOpts = { allowPrivate: Boolean(config?.allowPrivateUpstream) };
      const swiftShaPath = path.join(installInfo.appDir, '.swift-sha256');
      const localSwiftSha = fs.existsSync(swiftShaPath) ? fs.readFileSync(swiftShaPath, 'utf8').trim() : '';
      const targetArch = config.arch || process.arch;
      const sigInfo = detectCurrentSignature();
      state.signatureType = sigInfo.signatureType;
      state.isFormalSigned = Boolean(sigInfo.isFormalSigned);

      if (manifestUrl) {
        if (!isHttpUrl(manifestUrl)) throw new Error('自定义更新清单地址必须以 http:// 或 https:// 开头');
        await assertSafeUpstreamUrl(manifestUrl, ssrfOpts);
        const resp = await fetchWithTimeout(manifestUrl, { headers: { Accept: 'application/json' } }, 10000);
        if (!resp.ok) throw new Error(`拉取更新清单失败 (HTTP ${resp.status})`);
        const data = /** @type {any} */ (await resp.json());
        const selected = selectBestUpdatePackage({
          manifest: data,
          localSwiftSha,
          arch: targetArch,
          installMode: installInfo.mode,
          mirrorPrefix,
          isFormalSigned: sigInfo.isFormalSigned,
        });
        latestInfo = {
          version: String(data.version || '').replace(/^v/i, ''),
          notes: String(data.notes || data.body || ''),
          publishedAt: data.publishedAt || data.published_at || '',
          htmlUrl: data.htmlUrl || manifestUrl,
          ...selected,
          source: 'manifest',
        };
      } else {
        if (!/^[^/\s]+\/[^/\s]+$/.test(repo)) {
          throw new Error('GitHub 仓库格式应为 owner/repo（例如 XYPKQ896/animer）');
        }
        const ghApiBase = String(config.githubApiBase || 'https://api.github.com').replace(/\/+$/, '');
        const apiUrl = `${ghApiBase}/repos/${repo}/releases/latest`;
        await assertSafeUpstreamUrl(apiUrl, ssrfOpts);
        const resp = await fetchWithTimeout(
          apiUrl,
          {
            headers: {
              Accept: 'application/vnd.github+json',
              'User-Agent': config.bangumiUserAgent,
            },
          },
          10000
        );
        if (resp.status === 404) {
          throw new Error('该仓库尚未发布任何 GitHub Release（可推送 v1.x.x 标签触发自动打包，或使用本地更新包）');
        }
        if (!resp.ok) {
          throw new Error(`GitHub Release 接口返回 HTTP ${resp.status}`);
        }
        const release = /** @type {any} */ (await resp.json());
        const releaseAssets = Array.isArray(release.assets) ? release.assets : [];

        // Best-effort fetch sibling latest.json so we get deltaUrl, swiftSha256, x64 URLs, and SHA-256 digests
        let siblingManifest = null;
        const latestJsonAsset = releaseAssets.find((a) => /^latest\.json$/i.test(String(a?.name || '').trim()));
        const latestJsonUrl = latestJsonAsset?.browser_download_url || latestJsonAsset?.url || '';
        if (latestJsonUrl && isHttpUrl(latestJsonUrl)) {
          try {
            const mirroredJsonUrl = applyMirrorPrefix(latestJsonUrl, mirrorPrefix);
            await assertSafeUpstreamUrl(mirroredJsonUrl, ssrfOpts);
            const metaResp = await fetchWithTimeout(
              mirroredJsonUrl,
              { headers: { Accept: 'application/json', 'User-Agent': config.bangumiUserAgent } },
              8000
            );
            if (metaResp.ok) {
              siblingManifest = await metaResp.json();
            }
          } catch {
            // best-effort manifest lookup; proceed with release assets directly
          }
        }

        const selected = selectBestUpdatePackage({
          manifest: siblingManifest,
          releaseAssets,
          localSwiftSha,
          arch: targetArch,
          installMode: installInfo.mode,
          mirrorPrefix,
          isFormalSigned: sigInfo.isFormalSigned,
        });
        const fallbackUrl =
          selected.downloadUrl ||
          (release.zipball_url ? applyMirrorPrefix(release.zipball_url, mirrorPrefix) : '');

        latestInfo = {
          version: String(release.tag_name || release.name || '').replace(/^v/i, ''),
          notes: String(release.body || ''),
          publishedAt: release.published_at || '',
          htmlUrl: release.html_url || `https://github.com/${repo}/releases`,
          ...selected,
          downloadUrl: fallbackUrl,
          assetName: selected.assetName || `Animer-${release.tag_name || 'latest'}.zip`,
          source: 'github-releases',
        };
      }

      const hasUpdate = Boolean(latestInfo.version && compareSemver(latestInfo.version, config.version) > 0);
      state.latest = { ...latestInfo, hasUpdate };
      state.lastCheckedAt = Date.now();
      state.status = hasUpdate ? 'available' : 'up_to_date';
      state.message = hasUpdate
        ? `发现新版本 v${latestInfo.version}`
        : `当前已是最新版本 (v${config.version})`;

      return getStatus();
    } catch (err) {
      state.lastCheckedAt = Date.now();
      state.status = 'error';
      state.error = err.message;
      state.message = `检查更新失败：${err.message}`;
      return getStatus();
    }
  }

  function stageArchiveFile(archivePath, { expectedSha256 = '', sourceLabel = '' } = {}) {
    state.status = 'staging';
    state.message = '正在校验并解压更新包…';

    if (expectedSha256) {
      const actual = sha256File(archivePath);
      if (actual.toLowerCase() !== expectedSha256.toLowerCase()) {
        throw new Error(`更新包 SHA-256 校验不匹配（期望 ${expectedSha256.slice(0, 12)}…，实际 ${actual.slice(0, 12)}…）`);
      }
    }

    const workDir = path.dirname(archivePath);
    const extractDir = path.join(workDir, 'extracted');
    extractArchive(archivePath, extractDir);

    const payload = findExtractedPayload(extractDir);
    let stagedPath = payload.path;
    let stagedKind = payload.kind;

    // If running inside an installed macOS Animer.app and given a source zip, build a complete staged Animer.app!
    if (installInfo.mode === 'macos-app' && payload.kind === 'source-tree') {
      const sigInfo = detectCurrentSignature();
      state.signatureType = sigInfo.signatureType;
      state.isFormalSigned = Boolean(sigInfo.isFormalSigned);
      if (sigInfo.isFormalSigned) {
        /** @type {import('../types/animer.d.ts').HttpError} */
        const err = new Error(
          '当前 Animer.app 使用正式证书签名（如 Apple Developer ID），为避免破坏公证状态与系统通知权限，已跳过增量覆写与 ad-hoc 重签，请改用完整 Animer-*.app.zip 或 .dmg 更新包。'
        );
        err.code = 'FORMAL_SIGNATURE_REQUIRES_FULL_APP';
        throw err;
      }
      const stageAppRoot = path.join(workDir, 'staged-app');
      fs.mkdirSync(stageAppRoot, { recursive: true });
      stagedPath = stageNewMacAppFromSource(installInfo.bundlePath, payload.path, stageAppRoot);
      stagedKind = 'macos-app';
    }

    state.stagedUpdate = {
      workDir,
      kind: stagedKind,
      stagedPath,
      version: payload.version || state.latest?.version || '',
      sourceLabel: sourceLabel || path.basename(archivePath),
      sha256Verified: Boolean(expectedSha256),
    };
    state.status = 'ready';
    state.progress = 100;
    state.message = `更新包已就绪${state.stagedUpdate.version ? ` (v${state.stagedUpdate.version})` : ''}，点击「立即替换并重启」即可完成更新`;
    return getStatus();
  }

  async function downloadAndStage({
    downloadUrl = '',
    assetName = '',
    expectedSha256 = '',
    preferFull = false,
    _isFallbackRetry = false,
  } = {}) {
    const sigInfo = detectCurrentSignature();
    state.signatureType = sigInfo.signatureType;
    state.isFormalSigned = Boolean(sigInfo.isFormalSigned);
    const forceFullForFormalSig = installInfo.mode === 'macos-app' && Boolean(sigInfo.isFormalSigned);
    const useFullOverride = Boolean(
      (preferFull || forceFullForFormalSig) && !downloadUrl && state.latest?.fullDownloadUrl
    );
    const targetUrl = downloadUrl || (useFullOverride ? state.latest.fullDownloadUrl : state.latest?.downloadUrl) || '';
    if (!isHttpUrl(targetUrl)) {
      throw new Error('缺少有效的更新包下载地址');
    }
    await assertSafeUpstreamUrl(targetUrl, { allowPrivate: Boolean(config?.allowPrivateUpstream) });

    cleanupStaged();
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'animer-update-'));
    const guessName =
      assetName ||
      (useFullOverride ? state.latest?.fullAssetName : state.latest?.assetName) ||
      path.basename(new URL(targetUrl).pathname) ||
      'update.zip';
    const safeName = guessName.replace(/[^a-zA-Z0-9._-]/g, '-');
    const finalName = /\.(zip|dmg)$/i.test(safeName) ? safeName : `${safeName}.zip`;
    const archivePath = path.join(workDir, finalName);

    state.status = 'downloading';
    state.progress = 0;
    state.downloadedBytes = 0;
    state.totalBytes = Number((useFullOverride ? state.latest?.fullAssetSize : state.latest?.assetSize) || 0);
    state.error = '';
    state.message = `正在下载 ${finalName}…`;

    try {
      const resp = await fetchWithTimeout(targetUrl, { headers: { 'User-Agent': config.bangumiUserAgent } }, 120000);
      if (!resp.ok || !resp.body) {
        throw new Error(`下载更新包失败 (HTTP ${resp.status})`);
      }

      const contentLen = Number(resp.headers.get('content-length') || state.totalBytes || 0);
      state.totalBytes = contentLen;

      const out = fs.createWriteStream(archivePath);
      const reader = resp.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          out.write(Buffer.from(value));
          state.downloadedBytes += value.byteLength;
          if (contentLen > 0) {
            state.progress = Math.min(99, Math.round((state.downloadedBytes / contentLen) * 100));
          }
        }
      } finally {
        await new Promise((resolve) => out.end(resolve));
      }

      const resolvedExpectedSha =
        expectedSha256 || (useFullOverride ? state.latest?.fullSha256 : state.latest?.sha256) || '';
      return stageArchiveFile(archivePath, {
        expectedSha256: resolvedExpectedSha,
        sourceLabel: finalName,
      });
    } catch (err) {
      fs.rmSync(workDir, { recursive: true, force: true });
      if (
        err?.code === 'FORMAL_SIGNATURE_REQUIRES_FULL_APP' &&
        !_isFallbackRetry &&
        state.latest?.fullDownloadUrl &&
        state.latest.fullDownloadUrl !== targetUrl
      ) {
        state.message = '检测到当前应用为正式签名，已自动回退下载完整安装包…';
        return downloadAndStage({
          downloadUrl: state.latest.fullDownloadUrl,
          assetName: state.latest.fullAssetName,
          expectedSha256: state.latest.fullSha256,
          preferFull: true,
          _isFallbackRetry: true,
        });
      }
      state.status = 'error';
      state.error = err.message;
      state.message = `下载更新失败：${err.message}`;
      throw err;
    }
  }

  function stageUploadedBuffer(buffer, fileName = 'animer-update.zip') {
    if (!buffer || buffer.length < 100) {
      throw new Error('上传的更新包内容为空或无效');
    }
    cleanupStaged();
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'animer-update-'));
    const safeName = path.basename(String(fileName || 'animer-update.zip')).replace(/[^a-zA-Z0-9._-]/g, '-');
    const finalName = /\.(zip|dmg)$/i.test(safeName) ? safeName : `${safeName}.zip`;
    const archivePath = path.join(workDir, finalName);

    try {
      fs.writeFileSync(archivePath, buffer);
      return stageArchiveFile(archivePath, { sourceLabel: finalName });
    } catch (err) {
      fs.rmSync(workDir, { recursive: true, force: true });
      state.status = 'error';
      state.error = err.message;
      state.message = `更新包解析失败：${err.message}`;
      throw err;
    }
  }

  function buildSwapScript() {
    if (!state.stagedUpdate) {
      throw new Error('没有已就绪的更新包，请先下载或选择本地更新包');
    }

    const { workDir, kind, stagedPath } = state.stagedUpdate;
    const helperPath = path.join(workDir, 'apply-update.sh');
    const nodePid = process.pid;
    const parentPid = config.parentPid || 0;

    if (installInfo.mode === 'macos-app' && kind === 'macos-app') {
      const targetApp = installInfo.bundlePath;
      const backupApp = `${targetApp}.bak-${Date.now()}`;
      const elevatedHelperPath = path.join(workDir, 'elevated-swap.sh');
      const elevatedScript = `#!/bin/sh
set -e
TARGET=${shellQuote(targetApp)}
STAGED=${shellQuote(stagedPath)}
BACKUP=${shellQuote(backupApp)}
rm -rf "$BACKUP"
mv "$TARGET" "$BACKUP"
if mv "$STAGED" "$TARGET"; then
  xattr -cr "$TARGET" 2>/dev/null || true
  touch "$TARGET" 2>/dev/null || true
  rm -rf "$BACKUP"
else
  mv "$BACKUP" "$TARGET" 2>/dev/null || true
  exit 1
fi
`;
      fs.writeFileSync(elevatedHelperPath, elevatedScript, { mode: 0o755 });

      const script = `#!/bin/sh
set -e
sleep 0.5
# Gracefully ask macOS Animer.app to quit, then wait for parent & node processes to exit
osascript -e 'tell application "Animer" to quit' >/dev/null 2>&1 || true
for _ in 1 2 3 4 5 6 7 8 9 10; do
  kill -0 ${nodePid} 2>/dev/null || break
  sleep 0.3
done
kill -TERM ${nodePid} 2>/dev/null || true
${parentPid > 0 ? `kill -TERM ${parentPid} 2>/dev/null || true` : ''}
sleep 0.5
kill -KILL ${nodePid} 2>/dev/null || true
${parentPid > 0 ? `kill -KILL ${parentPid} 2>/dev/null || true` : ''}
sleep 0.2

TARGET=${shellQuote(targetApp)}
ELEVATED_SCRIPT=${shellQuote(elevatedHelperPath)}
WORKDIR=${shellQuote(workDir)}

if [ -w "$(dirname "$TARGET")" ] && [ -w "$TARGET" ]; then
  /bin/sh "$ELEVATED_SCRIPT"
else
  # Request native macOS admin authentication dialog without interpolating paths into AppleScript strings
  osascript -e 'on run argv' -e 'do shell script "/bin/sh " & quoted form of item 1 of argv with administrator privileges' -e 'end run' "$ELEVATED_SCRIPT"
fi

/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f "$TARGET" >/dev/null 2>&1 || true

rm -rf "$WORKDIR"
open -n "$TARGET"
`;
      fs.writeFileSync(helperPath, script, { mode: 0o755 });
      return { helperPath, elevatedHelperPath, mode: 'macos-app', target: targetApp };
    }

    // Portable directory mode: replace core directories in-place while preserving ./data and user files
    const targetDir = installInfo.appDir;
    const srcDir = kind === 'macos-app' ? path.join(stagedPath, 'Contents', 'Resources', 'app') : stagedPath;
    const script = `#!/bin/sh
set -e
sleep 0.5
TARGET=${shellQuote(targetDir)}
SRC=${shellQuote(srcDir)}
WORKDIR=${shellQuote(workDir)}

for item in src public sources scripts macos package.json README.md; do
  if [ -e "$SRC/$item" ]; then
    rm -rf "$TARGET/$item"
    cp -R "$SRC/$item" "$TARGET/$item"
  fi
done
if [ -d "$SRC/assets" ]; then
  mkdir -p "$TARGET/assets"
  for asset_entry in "$SRC/assets"/*; do
    [ -e "$asset_entry" ] || continue
    base_name="$(basename "$asset_entry")"
    rm -rf "$TARGET/assets/$base_name"
    cp -R "$asset_entry" "$TARGET/assets/$base_name"
  done
fi
rm -rf "$WORKDIR"
kill -TERM ${nodePid} 2>/dev/null || true
`;
    fs.writeFileSync(helperPath, script, { mode: 0o755 });
    return { helperPath, mode: 'portable-dir', target: targetDir };
  }

  function applyStagedUpdate({ dryRun = false } = {}) {
    const plan = buildSwapScript();
    if (dryRun) {
      return { ok: true, dryRun: true, ...plan };
    }

    state.status = 'applying';
    state.message =
      plan.mode === 'macos-app'
        ? '正在替换 Animer.app 并自动重启，请稍候…'
        : '正在替换核心文件并退出服务，请重新运行 npm start…';

    const child = spawn('/bin/sh', [plan.helperPath], {
      detached: true,
      stdio: 'ignore',
    });
    child.unref();

    return {
      ok: true,
      restarting: true,
      mode: plan.mode,
      target: plan.target,
      message: state.message,
    };
  }

  return {
    getStatus,
    checkForUpdates,
    downloadAndStage,
    stageUploadedBuffer,
    applyStagedUpdate,
    cleanupStaged,
  };
}
