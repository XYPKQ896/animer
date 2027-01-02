import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isHttpUrl } from '../utils/http.js';

const SHADERS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../assets/shaders');
const MAX_SUBTITLE_BYTES = 4 * 1024 * 1024;
const ALLOWED_SUB_EXTS = new Set(['ass', 'ssa', 'srt', 'vtt']);
const DEFAULT_IPC_POLL_MS = 5000;
const DEFAULT_IPC_STARTUP_TIMEOUT_MS = 20000;
const DEFAULT_IPC_QUERY_TIMEOUT_MS = 1500;
const MAX_IPC_SESSION_LIFETIME_MS = 8 * 60 * 60 * 1000;
const COMPLETION_THRESHOLD = 0.85;
const FINALE_COMPLETE_THRESHOLD = 0.94;

const AUDIO_PRESET_DEFAULTS = {
  off: { eq: [0, 0, 0, 0, 0], spatial: 0, loudnessNorm: false, nightMode: false },
  anime: { eq: [1.5, -1.5, 0.5, 2.2, 2.0], spatial: 0.25, loudnessNorm: false, nightMode: false },
  vocal: { eq: [-1.8, -2.2, 1.4, 3.6, 1.4], spatial: 0, loudnessNorm: true, nightMode: false },
  cinema: { eq: [3.2, -1.0, 0.2, 1.6, 2.4], spatial: 0.65, loudnessNorm: false, nightMode: false },
  night: { eq: [-2.5, -1.0, 0.8, 2.6, 0.8], spatial: 0.1, loudnessNorm: true, nightMode: true },
};

function clampNum(val, min, max) {
  const n = Number(val);
  if (!Number.isFinite(n)) return min;
  return Math.max(min, Math.min(max, n));
}

function buildAudioFilterSpec(settings = {}, audioConfigOverride = null) {
  if (audioConfigOverride === false) {
    return { af: null, volumePct: null };
  }
  const syncEnabled = audioConfigOverride !== null ? true : settings.audioExternalSync !== false;
  if (!syncEnabled) {
    return { af: null, volumePct: null };
  }

  const raw = audioConfigOverride && typeof audioConfigOverride === 'object' ? audioConfigOverride : null;
  const rawMode = raw?.mode ?? settings.audioMode ?? 'off';
  const mode = AUDIO_PRESET_DEFAULTS[rawMode] ? rawMode : 'off';
  const preset = AUDIO_PRESET_DEFAULTS[mode];

  const boost = clampNum(raw?.boost ?? settings.audioBoost ?? 1.0, 1.0, 2.0);
  const loudnessNorm =
    raw?.loudnessNorm !== undefined
      ? Boolean(raw.loudnessNorm)
      : settings.audioLoudnessNorm !== undefined
        ? Boolean(settings.audioLoudnessNorm)
        : Boolean(preset.loudnessNorm);
  const spatial = clampNum(raw?.spatial ?? settings.audioSpatial ?? preset.spatial, 0, 1);

  let eq = preset.eq;
  const candidateEq = raw?.eqGains ?? (settings.audioEqCustomized ? settings.audioEqGains : null);
  if (Array.isArray(candidateEq) && candidateEq.length === 5) {
    eq = candidateEq.map((g) => clampNum(g, -6, 6));
  }

  const hasEq = eq.some((g) => Math.abs(g) >= 0.2);
  const hasSpatial = spatial >= 0.1;
  const isNight = mode === 'night';
  const hasNorm = isNight || loudnessNorm;
  const hasBoost = boost > 1.01;

  if (mode === 'off' && !hasEq && !hasSpatial && !hasNorm && !hasBoost) {
    return { af: null, volumePct: null };
  }

  const filters = ['highpass=f=28'];
  if (Math.abs(eq[0]) >= 0.2) filters.push(`bass=g=${eq[0].toFixed(1)}:f=60:w=0.7`);
  if (Math.abs(eq[1]) >= 0.2) filters.push(`equalizer=f=250:t=q:w=1.1:g=${eq[1].toFixed(1)}`);
  if (Math.abs(eq[2]) >= 0.2) filters.push(`equalizer=f=1200:t=q:w=1.0:g=${eq[2].toFixed(1)}`);
  if (Math.abs(eq[3]) >= 0.2) filters.push(`equalizer=f=3200:t=q:w=1.2:g=${eq[3].toFixed(1)}`);
  if (Math.abs(eq[4]) >= 0.2) filters.push(`treble=g=${eq[4].toFixed(1)}:f=10000:w=0.7`);

  if (hasSpatial) {
    const stereoMult = (1.0 + spatial * 0.45).toFixed(2);
    filters.push(`extrastereo=m=${stereoMult}`);
  }
  if (isNight) {
    filters.push('dynaudnorm=f=100:g=11:p=0.90:m=8');
  } else if (loudnessNorm) {
    filters.push('dynaudnorm=f=150:g=15:p=0.92:m=4');
  }
  filters.push('alimiter=limit=0.95:attack=2:release=50');

  return {
    af: `lavfi=[${filters.join(',')}]`,
    volumePct: hasBoost ? Math.round(boost * 100) : null,
  };
}

function whichBinary(name) {
  try {
    const out = execFileSync('which', [name], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return out || null;
  } catch {
    return null;
  }
}

function isExecutableFile(p) {
  if (typeof p !== 'string' || !p || !path.isAbsolute(p) || /[\0\r\n]/.test(p)) return false;
  try {
    const st = fs.statSync(p);
    if (!st.isFile()) return false;
    fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function firstExisting(candidates = [], { requireExecutable = false } = {}) {
  for (const p of candidates) {
    if (!p || typeof p !== 'string' || !path.isAbsolute(p) || /[\0\r\n]/.test(p)) continue;
    if (requireExecutable) {
      if (isExecutableFile(p)) return p;
    } else if (fs.existsSync(p)) {
      return p;
    }
  }
  return null;
}

/**
 * Queries one or more mpv JSON IPC properties over a Unix Domain Socket.
 * Ignores asynchronous event lines (e.g. `{"event":...}`) without a matching request_id.
 *
 * @param {string} socketPath
 * @param {string[]} [properties]
 * @param {number} [timeoutMs]
 * @returns {Promise<import('../types/animer.d.ts').MpvIpcQueryResult>}
 */
export function queryMpvIpcProperties(
  socketPath,
  properties = ['time-pos', 'duration'],
  timeoutMs = DEFAULT_IPC_QUERY_TIMEOUT_MS
) {
  return new Promise((resolve) => {
    if (!socketPath || typeof socketPath !== 'string') {
      resolve({ connected: false, errorCode: 'EINVAL', error: 'missing socket path', values: {}, errors: {} });
      return;
    }

    const props = Array.isArray(properties) && properties.length > 0 ? properties : ['time-pos', 'duration'];
    /** @type {Map<number, string>} */
    const idToProp = new Map();
    /** @type {Record<string, any>} */
    const values = {};
    /** @type {Record<string, string>} */
    const errors = {};

    let settled = false;
    let connected = false;
    let buffer = '';
    const socket = net.createConnection(socketPath);

    /**
     * @param {import('../types/animer.d.ts').MpvIpcQueryResult} result
     */
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        socket.destroy();
      } catch {
        // ignore socket cleanup errors
      }
      resolve(result);
    };

    const timer = setTimeout(() => {
      finish({
        connected,
        errorCode: 'ETIMEDOUT',
        error: `IPC query timed out after ${timeoutMs}ms`,
        values,
        errors,
      });
    }, Math.max(150, Number(timeoutMs) || DEFAULT_IPC_QUERY_TIMEOUT_MS));
    timer?.unref?.();

    socket.on('connect', () => {
      connected = true;
      const lines = [];
      for (let i = 0; i < props.length; i++) {
        const reqId = i + 1;
        idToProp.set(reqId, props[i]);
        lines.push(JSON.stringify({ command: ['get_property', props[i]], request_id: reqId }));
      }
      try {
        socket.write(`${lines.join('\n')}\n`);
      } catch (err) {
        finish({
          connected: false,
          errorCode: err?.code || 'EPIPE',
          error: err?.message || 'IPC write failed',
          values,
          errors,
        });
      }
    });

    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      let nl = buffer.indexOf('\n');
      while (nl >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (line) {
          try {
            const msg = JSON.parse(line);
            const reqId = Number(msg?.request_id);
            if (Number.isInteger(reqId) && idToProp.has(reqId)) {
              const prop = idToProp.get(reqId);
              idToProp.delete(reqId);
              if (msg.error === 'success') {
                values[prop] = msg.data;
              } else {
                errors[prop] = String(msg.error || 'error');
              }
            }
          } catch {
            // ignore malformed/partial lines
          }
        }
        nl = buffer.indexOf('\n');
      }
      if (idToProp.size === 0) {
        finish({ connected: true, values, errors });
      }
    });

    socket.on('error', (err) => {
      finish({
        connected: false,
        errorCode: /** @type {any} */ (err)?.code || 'ERR_SOCKET',
        error: err?.message || 'IPC socket error',
        values,
        errors,
      });
    });

    socket.on('close', () => {
      if (!settled) {
        finish({
          connected,
          errorCode: connected ? '' : 'ECONNCLOSED',
          error: connected ? '' : 'IPC socket closed before response',
          values,
          errors,
        });
      }
    });
  });
}

/**
 * Creates the external player controller (IINA / mpv) with bidirectional mpv JSON IPC progress sync.
 *
 * @param {import('../types/animer.d.ts').AnimerStore} store
 * @param {Partial<import('../types/animer.d.ts').AnimerConfig>} [config]
 * @param {{ bangumiSyncService?: any, icloudSyncService?: any, logger?: import('../types/animer.d.ts').Logger | null }} [deps]
 * @returns {import('../types/animer.d.ts').ExternalPlayerService}
 */
export function createExternalPlayerService(store, config = {}, deps = {}) {
  const { bangumiSyncService = null, icloudSyncService = null, logger = null } = deps || {};
  let cachedDetect = null; // { key, expiresAt, result }
  const DETECT_CACHE_TTL_MS = 60 * 1000;
  /** @type {Map<string, any>} */
  const activeSessions = new Map();

  const pollIntervalMs = Math.max(50, Number(config.externalPlayerPollIntervalMs || DEFAULT_IPC_POLL_MS));
  const startupTimeoutMs = Math.max(300, Number(config.externalPlayerStartupTimeoutMs || DEFAULT_IPC_STARTUP_TIMEOUT_MS));
  const queryTimeoutMs = Math.max(150, Math.min(DEFAULT_IPC_QUERY_TIMEOUT_MS, pollIntervalMs * 2));

  function createIpcSocketPath() {
    const baseDir =
      config.ipcSocketDir ||
      (process.platform !== 'win32' && fs.existsSync('/tmp') ? '/tmp' : os.tmpdir());
    fs.mkdirSync(baseDir, { recursive: true });
    return path.join(baseDir, `animer-ipc-${process.pid}-${crypto.randomBytes(6).toString('hex')}.sock`);
  }

  function materializeTempSubtitle(subtitle) {
    if (!subtitle || typeof subtitle !== 'object' || typeof subtitle.content !== 'string') return null;
    const content = subtitle.content;
    if (!content.trim() || Buffer.byteLength(content, 'utf8') > MAX_SUBTITLE_BYTES) return null;

    const rawFormat = String(subtitle.format || path.extname(String(subtitle.name || '')).replace(/^\./, '') || 'srt')
      .toLowerCase()
      .replace(/[^a-z0-9]/g, '');
    const ext = ALLOWED_SUB_EXTS.has(rawFormat) ? rawFormat : 'srt';
    const baseDir = path.join(config.dataDir || os.tmpdir(), 'tmp-subtitles');
    fs.mkdirSync(baseDir, { recursive: true });

    const hash = crypto.createHash('sha1').update(content, 'utf8').digest('hex').slice(0, 16);
    const filePath = path.join(baseDir, `animer-sub-${hash}.${ext}`);
    fs.writeFileSync(filePath, content, 'utf8');

    // Prune oldest temp subtitle files when exceeding 20 entries
    try {
      const entries = fs
        .readdirSync(baseDir)
        .filter((f) => f.startsWith('animer-sub-'))
        .map((f) => {
          const full = path.join(baseDir, f);
          const st = fs.statSync(full);
          return { full, mtimeMs: st.mtimeMs };
        })
        .sort((a, b) => b.mtimeMs - a.mtimeMs);
      for (const old of entries.slice(20)) {
        try {
          fs.unlinkSync(old.full);
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore prune error
    }

    const rawDelay = Number(subtitle.offsetSec || 0);
    const delaySec = Number.isFinite(rawDelay) ? Number(Math.max(-300, Math.min(300, rawDelay)).toFixed(2)) : 0;
    return { filePath, delaySec };
  }

  function detectPlayers(force = false) {
    const settings = store.getSettings();
    const cacheKey = `${settings.iinaPath || ''}|${settings.mpvPath || ''}|${settings.externalPlayerMode || 'proxy'}`;
    if (!force && cachedDetect && cachedDetect.key === cacheKey && cachedDetect.expiresAt > Date.now()) {
      return cachedDetect.result;
    }

    const home = os.homedir();
    const isMac = process.platform === 'darwin';

    const iinaCli =
      firstExisting(
        [
          settings.iinaPath,
          '/Applications/IINA.app/Contents/MacOS/iina-cli',
          path.join(home, 'Applications/IINA.app/Contents/MacOS/iina-cli'),
          '/opt/homebrew/bin/iina-cli',
          '/usr/local/bin/iina-cli',
        ],
        { requireExecutable: true }
      ) || whichBinary('iina-cli');

    const iinaApp = isMac
      ? firstExisting(['/Applications/IINA.app', path.join(home, 'Applications/IINA.app')])
      : null;

    const mpvBin =
      firstExisting(
        [
          settings.mpvPath,
          '/opt/homebrew/bin/mpv',
          '/usr/local/bin/mpv',
          '/Applications/mpv.app/Contents/MacOS/mpv',
          path.join(home, 'Applications/mpv.app/Contents/MacOS/mpv'),
        ],
        { requireExecutable: true }
      ) || whichBinary('mpv');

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

  /**
   * Builds CLI launch arguments for mpv or IINA, including optional Unix IPC socket for progress sync.
   *
   * @param {import('../types/animer.d.ts').ExternalPlayerLaunchOptions} options
   * @returns {import('../types/animer.d.ts').ExternalPlayerLaunchSpec}
   */
  function buildLaunchSpec({
    player,
    proxyUrl,
    rawUrl,
    headers = {},
    title = '',
    startSec = 0,
    mode = null,
    superResMode = null,
    audioConfig = null,
    subtitle = null,
    ipcSocketPath = '',
  }) {
    const detected = detectPlayers();
    const settings = store.getSettings();
    const useMode = mode || detected.mode || 'proxy';
    const playUrl = useMode === 'direct' && rawUrl ? rawUrl : proxyUrl || rawUrl;
    if (!playUrl) {
      throw new Error('缺少可播放的视频流地址');
    }
    if (!isHttpUrl(playUrl)) {
      /** @type {import('../types/animer.d.ts').HttpError} */
      const err = new Error('视频流地址必须为合法的 http/https URL');
      err.statusCode = 400;
      throw err;
    }

    const activeSrMode =
      superResMode !== null && superResMode !== undefined
        ? superResMode
        : settings.superResExternalSync !== false
          ? settings.superResMode || 'off'
          : 'off';
    const shaderPath = resolveShaderForMode(activeSrMode);
    const isAnime4k = activeSrMode === 'anime4k-fast' || activeSrMode === 'anime4k-hq';
    const audioSpec = buildAudioFilterSpec(settings, audioConfig);
    const subSpec =
      subtitle && settings.subtitleExternalSync !== false ? materializeTempSubtitle(subtitle) : null;

    const cleanTitle = String(title || 'Animer').replace(/[\r\n]+/g, ' ').trim();
    const safeStart = Math.max(0, Math.floor(Number(startSec || 0)));
    const safeIpcPath =
      typeof ipcSocketPath === 'string' && ipcSocketPath.trim() && !/[\0\r\n]/.test(ipcSocketPath)
        ? ipcSocketPath.trim()
        : '';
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
        if (audioSpec.af) {
          args.push(`--mpv-af=${audioSpec.af}`);
        }
        if (audioSpec.volumePct) {
          args.push('--mpv-volume-max=200', `--mpv-volume=${audioSpec.volumePct}`);
        }
        if (subSpec?.filePath) {
          args.push(`--mpv-sub-file=${subSpec.filePath}`);
          if (Math.abs(subSpec.delaySec) >= 0.05) {
            args.push(`--mpv-sub-delay=${subSpec.delaySec}`);
          }
        }
        if (safeStart > 1) args.push(`--mpv-start=${safeStart}`);
        if (useMode === 'direct' && headerPairs.length > 0) {
          args.push(`--mpv-http-header-fields=${headerPairs.join(',')}`);
        }
        if (safeIpcPath) {
          args.push(`--mpv-input-ipc-server=${safeIpcPath}`);
        }
        args.push(playUrl);
        return {
          ok: true,
          command: info.cliPath,
          args,
          playUrl,
          method: 'cli',
          superResShader: shaderPath,
          audioFilter: audioSpec.af,
          subtitleFile: subSpec?.filePath || null,
          ipcSocketPath: safeIpcPath || null,
        };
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
        ipcSocketPath: null,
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
      if (audioSpec.af) {
        args.push(`--af=${audioSpec.af}`);
      }
      if (audioSpec.volumePct) {
        args.push('--volume-max=200', `--volume=${audioSpec.volumePct}`);
      }
      if (subSpec?.filePath) {
        args.push(`--sub-file=${subSpec.filePath}`);
        if (Math.abs(subSpec.delaySec) >= 0.05) {
          args.push(`--sub-delay=${subSpec.delaySec}`);
        }
      }
      if (safeStart > 1) args.push(`--start=${safeStart}`);
      if (useMode === 'direct' && headerPairs.length > 0) {
        args.push(`--http-header-fields=${headerPairs.join(',')}`);
      }
      if (safeIpcPath) {
        args.push(`--input-ipc-server=${safeIpcPath}`);
      }
      args.push(playUrl);
      return {
        ok: true,
        command: info.cliPath,
        args,
        playUrl,
        method: 'cli',
        superResShader: shaderPath,
        audioFilter: audioSpec.af,
        subtitleFile: subSpec?.filePath || null,
        ipcSocketPath: safeIpcPath || null,
      };
    }

    throw new Error(`不支持的外置播放器: ${player}`);
  }

  /**
   * Starts a background low-frequency IPC poller for an external player process.
   * Writes progress deltas back to `watch_history` (+ `watch_activity`), triggers Bangumi episode sync
   * & favorite status auto-tracking at completion thresholds, and cleans up the socket on exit.
   *
   * @param {{ sessionId: string, player: string, socketPath: string, tracking: import('../types/animer.d.ts').ExternalPlayerTracking, startSec: number, child: import('node:child_process').ChildProcess }} opts
   */
  function startProgressTrackingSession({ sessionId, player, socketPath, tracking, startSec, child }) {
    const animeId = String(tracking.animeId || '').trim();
    const episodeNumber = Number(tracking.episodeNumber);
    const totalEpisodes = Number(tracking.totalEpisodes || 0);
    const maxConsecutiveErrors = 2;

    const session = {
      sessionId,
      player,
      animeId,
      episodeNumber,
      socketPath,
      startedAt: Date.now(),
      everConnected: false,
      consecutiveErrors: 0,
      lastSavedPos: Math.max(0, Number(startSec || 0)),
      lastSavedDur: 0,
      pushedCompleted: false,
      promotedWatching: false,
      promotedCompleted: false,
      polling: false,
      closed: false,
      /** @type {NodeJS.Timeout | null} */
      initialTimer: null,
      /** @type {NodeJS.Timeout | null} */
      pollTimer: null,
      cleanup: (/** @type {string} */ _reason) => {},
    };

    const cleanup = (reason = 'finished') => {
      if (session.closed) return;
      session.closed = true;
      if (session.initialTimer) {
        clearTimeout(session.initialTimer);
        session.initialTimer = null;
      }
      if (session.pollTimer) {
        clearInterval(session.pollTimer);
        session.pollTimer = null;
      }
      activeSessions.delete(sessionId);
      try {
        fs.rmSync(socketPath, { force: true });
      } catch {
        // ignore socket unlink errors
      }
      logger?.info?.(
        'external-player',
        `Stopped IPC sync (${player}, anime=${animeId} ep=${episodeNumber}, lastPos=${session.lastSavedPos.toFixed(1)}s): ${reason}`
      );
    };
    session.cleanup = cleanup;

    /**
     * @param {number} posSec
     * @param {number} durSec
     */
    const applyProgress = (posSec, durSec) => {
      const cleanPos = Number(Math.max(0, posSec).toFixed(1));
      const cleanDur = Number(
        (Number.isFinite(durSec) && durSec > 0 ? durSec : session.lastSavedDur).toFixed(1)
      );
      const reachedCompletion = cleanDur > 30 && cleanPos / cleanDur >= COMPLETION_THRESHOLD;
      const shouldPersist =
        Math.abs(cleanPos - session.lastSavedPos) >= 2 ||
        (reachedCompletion && !session.pushedCompleted) ||
        (cleanDur > 0 && session.lastSavedDur === 0 && cleanPos > 0);

      if (!shouldPersist) return;

      const saved = store.upsertProgress({
        anime_id: animeId,
        episode_number: episodeNumber,
        episode_title: String(tracking.episodeTitle || ''),
        anime_title: String(tracking.animeTitle || ''),
        anime_title_cn: String(tracking.animeTitleCn || ''),
        cover: String(tracking.cover || ''),
        source_id: String(tracking.sourceId || ''),
        source_name: String(tracking.sourceName || ''),
        route_name: String(tracking.routeName || ''),
        stream_url: String(tracking.streamUrl || ''),
        position_sec: cleanPos,
        duration_sec: cleanDur,
      });

      session.lastSavedPos = cleanPos;
      if (cleanDur > 0) session.lastSavedDur = cleanDur;
      icloudSyncService?.scheduleAutoBackup?.('external-progress-updated');

      const savedDur = Number(saved?.duration_sec || cleanDur);
      const savedPos = Number(saved?.position_sec || cleanPos);
      if (savedDur > 30 && savedPos / savedDur >= COMPLETION_THRESHOLD && !session.pushedCompleted) {
        session.pushedCompleted = true;
        bangumiSyncService?.maybeAutoPushEpisode?.(animeId, episodeNumber);
      }

      const settings = store.getSettings();
      if (settings.autoTrackFavorites !== false) {
        const fav = store.getFavorite(animeId);
        if (fav) {
          if (!session.promotedWatching && (fav.status === 'plan' || fav.status === 'dropped') && savedPos >= 15) {
            session.promotedWatching = true;
            store.upsertFavorite({ ...fav, status: 'watching' });
            bangumiSyncService?.maybeAutoPushFavorite?.(animeId, 'watching');
          } else if (
            !session.promotedCompleted &&
            fav.status === 'watching' &&
            savedDur > 30 &&
            savedPos / savedDur >= FINALE_COMPLETE_THRESHOLD
          ) {
            const effTotal = totalEpisodes > 0 ? totalEpisodes : Number(fav.total_eps || 0);
            if (effTotal > 0 && episodeNumber >= effTotal) {
              session.promotedCompleted = true;
              store.upsertFavorite({ ...fav, status: 'completed' });
              bangumiSyncService?.maybeAutoPushFavorite?.(animeId, 'completed');
            }
          }
        }
      }
    };

    const pollOnce = async () => {
      if (session.closed || session.polling) return;
      if (Date.now() - session.startedAt > MAX_IPC_SESSION_LIFETIME_MS) {
        cleanup('max-lifetime');
        return;
      }
      session.polling = true;
      try {
        const res = await queryMpvIpcProperties(socketPath, ['time-pos', 'duration'], queryTimeoutMs);
        if (session.closed) return;
        if (res.connected) {
          session.everConnected = true;
          session.consecutiveErrors = 0;
          const rawPos = Number(res.values['time-pos']);
          const rawDur = Number(res.values.duration);
          if (Number.isFinite(rawPos) && rawPos >= 0) {
            applyProgress(rawPos, Number.isFinite(rawDur) && rawDur > 0 ? rawDur : 0);
          }
        } else {
          session.consecutiveErrors += 1;
          if (session.everConnected && session.consecutiveErrors >= maxConsecutiveErrors) {
            cleanup('socket-closed');
          } else if (!session.everConnected && Date.now() - session.startedAt > startupTimeoutMs) {
            cleanup('startup-timeout');
          }
        }
      } catch {
        // never crash background poller
      } finally {
        session.polling = false;
      }
    };

    activeSessions.set(sessionId, session);

    child.once('exit', () => {
      // mpv exits directly when user closes the window; iina-cli exits immediately after handing off to IINA.app
      if (player === 'mpv' && !session.closed) {
        pollOnce().finally(() => cleanup('mpv-exited'));
      }
    });
    child.once('error', () => {
      cleanup('spawn-error');
    });

    const initialDelay = Math.min(800, pollIntervalMs);
    session.initialTimer = setTimeout(() => {
      session.initialTimer = null;
      pollOnce();
    }, initialDelay);
    session.initialTimer?.unref?.();

    session.pollTimer = setInterval(pollOnce, pollIntervalMs);
    session.pollTimer?.unref?.();
    return session;
  }

  /**
   * Launches an external player and optionally attaches Unix socket IPC progress sync.
   *
   * @param {import('../types/animer.d.ts').ExternalPlayerLaunchOptions} options
   */
  function launch(options) {
    const tracking =
      options?.tracking &&
      String(options.tracking.animeId || '').trim() &&
      Number.isFinite(Number(options.tracking.episodeNumber))
        ? options.tracking
        : null;

    let ipcSocketPath = '';
    if (tracking && process.platform !== 'win32') {
      const detected = detectPlayers();
      const canAttachIpc =
        (options.player === 'mpv' && detected.players.mpv.installed) ||
        (options.player === 'iina' && detected.players.iina.method === 'cli');
      if (canAttachIpc) {
        ipcSocketPath = createIpcSocketPath();
      }
    }

    const spec = buildLaunchSpec({ ...options, ipcSocketPath });
    if (!spec.ok) return spec;

    const child = spawn(spec.command, spec.args, {
      detached: true,
      stdio: 'ignore',
    });
    child.unref();

    let sessionId = '';
    const ipcSync = Boolean(tracking && spec.ipcSocketPath);
    if (ipcSync && spec.ipcSocketPath) {
      sessionId = `ext_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
      startProgressTrackingSession({
        sessionId,
        player: options.player,
        socketPath: spec.ipcSocketPath,
        tracking,
        startSec: Number(options.startSec || 0),
        child,
      });
    }

    return {
      ok: true,
      player: options.player,
      method: spec.method,
      command: spec.command,
      playUrl: spec.playUrl,
      ipcSync,
      sessionId: sessionId || undefined,
      ipcSocketPath: ipcSync ? spec.ipcSocketPath : undefined,
      message: ipcSync
        ? `已调用 ${options.player.toUpperCase()} 播放（已开启进度自动回传）`
        : `已调用 ${options.player.toUpperCase()} 播放`,
    };
  }

  /**
   * Returns summaries of currently active external player IPC tracking sessions.
   * @returns {import('../types/animer.d.ts').ExternalPlayerSessionSummary[]}
   */
  function getActiveSessions() {
    return [...activeSessions.values()].map((s) => ({
      sessionId: s.sessionId,
      player: s.player,
      animeId: s.animeId,
      episodeNumber: s.episodeNumber,
      socketPath: s.socketPath,
      startedAt: s.startedAt,
      everConnected: s.everConnected,
      lastSavedPos: s.lastSavedPos,
      lastSavedDur: s.lastSavedDur,
      pushedCompleted: s.pushedCompleted,
    }));
  }

  function close() {
    for (const s of [...activeSessions.values()]) {
      s.cleanup('server-shutdown');
    }
    activeSessions.clear();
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
    getActiveSessions,
    revealDirectory,
    close,
  };
}
