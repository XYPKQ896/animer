import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SHADERS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../assets/shaders');

function whichBinary(name) {
  try {
    const out = execFileSync('which', [name], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return out || null;
  } catch {
    return null;
  }
}

function firstExisting(candidates = []) {
  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }
  return null;
}

export function createExternalPlayerService(store) {
  let cachedDetect = null; // { key, expiresAt, result }
  const DETECT_CACHE_TTL_MS = 60 * 1000;

  function detectPlayers(force = false) {
    const settings = store.getSettings();
    const cacheKey = `${settings.iinaPath || ''}|${settings.mpvPath || ''}|${settings.externalPlayerMode || 'proxy'}`;
    if (!force && cachedDetect && cachedDetect.key === cacheKey && cachedDetect.expiresAt > Date.now()) {
      return cachedDetect.result;
    }

    const home = os.homedir();
    const isMac = process.platform === 'darwin';

    const iinaCli =
      firstExisting([
        settings.iinaPath,
        '/Applications/IINA.app/Contents/MacOS/iina-cli',
        path.join(home, 'Applications/IINA.app/Contents/MacOS/iina-cli'),
        '/opt/homebrew/bin/iina-cli',
        '/usr/local/bin/iina-cli',
      ]) || whichBinary('iina-cli');

    const iinaApp = isMac
      ? firstExisting(['/Applications/IINA.app', path.join(home, 'Applications/IINA.app')])
      : null;

    const mpvBin =
      firstExisting([
        settings.mpvPath,
        '/opt/homebrew/bin/mpv',
        '/usr/local/bin/mpv',
        '/Applications/mpv.app/Contents/MacOS/mpv',
        path.join(home, 'Applications/mpv.app/Contents/MacOS/mpv'),
      ]) || whichBinary('mpv');

    const result = {
      platform: process.platform,
      arch: process.arch,
      mode: settings.externalPlayerMode || 'proxy',
      players: {
        iina: {
          id: 'iina',
          name: 'IINA',
          installed: Boolean(iinaCli || iinaApp),
          cliPath: iinaCli,
          appPath: iinaApp,
          method: iinaCli ? 'cli' : iinaApp ? 'url-scheme' : 'unavailable',
          installHint: 'brew install --cask iina',
        },
        mpv: {
          id: 'mpv',
          name: 'mpv',
          installed: Boolean(mpvBin),
          cliPath: mpvBin,
          method: mpvBin ? 'cli' : 'unavailable',
          installHint: 'brew install mpv',
        },
      },
    };

    cachedDetect = { key: cacheKey, expiresAt: Date.now() + DETECT_CACHE_TTL_MS, result };
    return result;
  }

  function resolveShaderForMode(mode) {
    if (!mode || mode === 'off') return null;
    const filename = mode === 'cas' ? 'animer-cas.glsl' : 'animer-anime4k.glsl';
    const fullPath = path.join(SHADERS_DIR, filename);
    return fs.existsSync(fullPath) ? fullPath : null;
  }

  function buildLaunchSpec({
    player,
    proxyUrl,
    rawUrl,
    headers = {},
    title = '',
    startSec = 0,
    mode = null,
    superResMode = null,
  }) {
    const detected = detectPlayers();
    const settings = store.getSettings();
    const useMode = mode || detected.mode || 'proxy';
    const playUrl = useMode === 'direct' && rawUrl ? rawUrl : proxyUrl || rawUrl;
    if (!playUrl) {
      throw new Error('缺少可播放的视频流地址');
    }

    const activeSrMode =
      superResMode !== null && superResMode !== undefined
        ? superResMode
        : settings.superResExternalSync !== false
          ? settings.superResMode || 'off'
          : 'off';
    const shaderPath = resolveShaderForMode(activeSrMode);
    const isAnime4k = activeSrMode === 'anime4k-fast' || activeSrMode === 'anime4k-hq';

    const cleanTitle = String(title || 'Animer').replace(/[\r\n]+/g, ' ').trim();
    const safeStart = Math.max(0, Math.floor(Number(startSec || 0)));
    const headerPairs = Object.entries(headers || {})
      .filter(([k, v]) => k && v)
      .map(([k, v]) => `${k}: ${v}`);

    if (player === 'iina') {
      const info = detected.players.iina;
      if (!info.installed) {
        return {
          ok: false,
          notInstalled: true,
          player: 'iina',
          playUrl,
          message: '未检测到本机安装 IINA，请先安装或在「设置」中指定 iina-cli 路径。',
          installHint: info.installHint,
        };
      }

      if (info.cliPath) {
        const args = [
          `--mpv-force-media-title=${cleanTitle}`,
          '--mpv-cache=yes',
          '--mpv-demuxer-max-bytes=128MiB',
          '--mpv-demuxer-readahead-secs=30',
        ];
        if (shaderPath) {
          args.push(`--mpv-glsl-shaders=${shaderPath}`);
          if (isAnime4k) args.push('--mpv-scale=ewa_lanczossharp');
        }
        if (safeStart > 1) args.push(`--mpv-start=${safeStart}`);
        if (useMode === 'direct' && headerPairs.length > 0) {
          args.push(`--mpv-http-header-fields=${headerPairs.join(',')}`);
        }
        args.push(playUrl);
        return { ok: true, command: info.cliPath, args, playUrl, method: 'cli', superResShader: shaderPath };
      }

      // macOS IINA URL scheme fallback
      const iinaUrl = `iina://weblink?url=${encodeURIComponent(playUrl)}`;
      return {
        ok: true,
        command: 'open',
        args: ['-a', 'IINA', iinaUrl],
        playUrl,
        method: 'url-scheme',
        superResShader: null,
      };
    }

    if (player === 'mpv') {
      const info = detected.players.mpv;
      if (!info.installed) {
        return {
          ok: false,
          notInstalled: true,
          player: 'mpv',
          playUrl,
          message: '未检测到本机安装 mpv，请先通过 Homebrew 安装或在「设置」中指定路径。',
          installHint: info.installHint,
        };
      }

      const args = [
        `--force-media-title=${cleanTitle}`,
        '--keep-open=yes',
        '--cache=yes',
        '--demuxer-max-bytes=128MiB',
        '--demuxer-readahead-secs=30',
      ];
      if (shaderPath) {
        args.push(`--glsl-shaders=${shaderPath}`);
        if (isAnime4k) args.push('--scale=ewa_lanczossharp');
      }
      if (safeStart > 1) args.push(`--start=${safeStart}`);
      if (useMode === 'direct' && headerPairs.length > 0) {
        args.push(`--http-header-fields=${headerPairs.join(',')}`);
      }
      args.push(playUrl);
      return { ok: true, command: info.cliPath, args, playUrl, method: 'cli', superResShader: shaderPath };
    }

    throw new Error(`不支持的外置播放器: ${player}`);
  }

  function launch(options) {
    const spec = buildLaunchSpec(options);
    if (!spec.ok) return spec;

    const child = spawn(spec.command, spec.args, {
      detached: true,
      stdio: 'ignore',
    });
    child.unref();

    return {
      ok: true,
      player: options.player,
      method: spec.method,
      command: spec.command,
      playUrl: spec.playUrl,
      message: `已调用 ${options.player.toUpperCase()} 播放`,
    };
  }

  function revealDirectory(dirPath) {
    if (!dirPath || !fs.existsSync(dirPath)) {
      return { ok: false, message: '目录不存在' };
    }
    const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'linux' ? 'xdg-open' : null;
    if (!cmd) {
      return { ok: false, path: dirPath, message: '当前系统不支持自动打开目录' };
    }
    try {
      const child = spawn(cmd, [dirPath], { detached: true, stdio: 'ignore' });
      child.unref();
      return { ok: true, path: dirPath };
    } catch (err) {
      return { ok: false, path: dirPath, message: err.message };
    }
  }

  return {
    detectPlayers,
    buildLaunchSpec,
    launch,
    revealDirectory,
  };
}
