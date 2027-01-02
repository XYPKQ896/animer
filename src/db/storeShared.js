export const DEFAULT_SETTINGS = {
  danmakuProvider: 'auto', // 'auto' | 'mainland' | 'bilibili' | 'animeko' | 'tencent' | 'iqiyi' | 'gamer' | 'dandanplay'
  dandanplayBaseUrl: 'https://api.dandanplay.net',
  dandanplayAppId: '',
  dandanplayAppSecret: '',
  danmakuChConvert: 1, // 0: 原样, 1: 简体, 2: 繁体 (Kazumi/Dandanplay chConvert)
  danmakuSourceBilibili: true,
  danmakuSourceAnimeko: true,
  danmakuSourceTencent: true,
  danmakuSourceIqiyi: true,
  danmakuSourceGamer: true,
  danmakuSourceDandan: true,
  danmakuSourceOther: true,
  bangumiToken: '',
  externalPlayerMode: 'proxy', // 'proxy' | 'direct'
  iinaPath: '',
  mpvPath: '',
  skipOpSeconds: 85,
  showSkipOpPill: true,
  autoSkipEdSeconds: 0,
  playerVolume: 0.9,
  playerMuted: false,
  playerPlaybackRate: 1.0,
  autoPlayNext: true,
  autoSourceFailover: true,
  autoTrackFavorites: true,
  danmakuEnabled: true,
  danmakuOpacity: 0.85,
  danmakuFontSize: 22,
  danmakuFontWeight: 600,
  danmakuStrokeWidth: 1.5,
  danmakuLineHeight: 1.4,
  danmakuDuration: 8.0, // Kazumi canvas_danmaku scroll duration (2-16s)
  danmakuStaticDuration: 4.0, // top/bottom fixed duration (1-10s)
  danmakuSpeed: 1.0, // kept for backward compatibility
  danmakuArea: 0.75,
  danmakuSafeArea: true, // reserve bottom space for subtitles
  danmakuMassiveMode: false, // allow track overflow layering when dense
  danmakuHideScroll: false,
  danmakuHideTop: false,
  danmakuHideBottom: false,
  danmakuDisableColor: false, // force pure white danmaku
  danmakuFollowSpeed: true, // scale scroll speed with video playbackRate
  danmakuAutoScaleFont: false, // scale font size dynamically with player height
  danmakuMerge: true, // pakku/Kazumi duplicate merging with ×N counter
  danmakuMergeWindowSec: 15,
  danmakuHeatmapEnabled: true, // High-energy density curve above scrubber
  danmakuShieldRules: [], // string[] of keywords or /regex/
  danmakuSearchHistory: [], // recent manual danmaku search queries
  danmakuDensity: 1.0,
  superResMode: 'off', // 'off' | 'cas' | 'anime4k-fast' | 'anime4k-hq'
  superResStrength: 0.65,
  superResDenoise: 0.35,
  superResVivid: false,
  superResExternalSync: true,
  audioMode: 'anime', // 'off' | 'anime' | 'vocal' | 'cinema' | 'night'
  audioBoost: 1.0, // 1.0 .. 2.0 (100% .. 200% preamp with -1dB safety limiter)
  audioLoudnessNorm: false,
  audioClarity: 0.3, // 0 .. 1 high-frequency harmonic exciter
  audioSpatial: 0.25, // 0 .. 1 Mid-Side stereo soundstage widening
  audioEqGains: [1.5, -1.5, 0.5, 2.2, 2.0], // [60Hz, 250Hz, 1.2kHz, 3.2kHz, 10kHz]
  audioEqCustomized: false,
  audioExternalSync: true,
  subtitleEnabled: true,
  subtitleFontSize: 24,
  subtitleBottomOffset: 7,
  subtitleBgOpacity: 0.45,
  subtitleColor: '#ffffff',
  subtitleRespectAssStyle: true,
  subtitleExternalSync: true,
  bangumiAutoSync: false,
  bangumiSyncEpisodes: true,
  bangumiLastSyncAt: 0,
  bangumiUsername: '',
  useKeychain: false,
  allowScriptPlugins: false, // Safe declarative JSON-only mode by default for user plugins
  sourcePatrolEnabled: false,
  sourcePatrolIntervalMinutes: 360,
  sourceAutoDisableThreshold: 3,
  sourcePatrolLastRunAt: 0,
  episodeWatchEnabled: true,
  episodeWatchIntervalMinutes: 120,
  episodeWatchLastRunAt: 0,
  screenshotMode: 'composite', // 'clean' | 'composite'
  screenshotSaveToDisk: false,
  screenshotDir: '',
  icloudAutoBackup: false,
  icloudBackupDir: '',
  icloudSyncCustomSources: true,
  icloudLastBackupAt: 0,
  icloudLastRestoreAt: 0,
  useCdnHlsFallback: true,
  autoCheckUpdates: true,
  updateRepo: 'XYPKQ896/animer',
  updateMirrorPrefix: '',
  updateManifestUrl: '',
};

export const SENSITIVE_SETTING_KEYS = new Set(['bangumiToken', 'dandanplayAppSecret']);

export const PRESERVE_LOCAL_SETTING_KEYS = [
  'useKeychain',
  'allowScriptPlugins',
  'icloudBackupDir',
  'icloudLastBackupAt',
  'icloudLastRestoreAt',
  'iinaPath',
  'mpvPath',
  'screenshotDir',
];

export function toLocalDateKey(ts = Date.now()) {
  const d = new Date(Number(ts) || Date.now());
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function redactSettingsForExport(settings = {}, includeSecrets = false) {
  const out = { ...settings };
  if (!includeSecrets) {
    for (const key of SENSITIVE_SETTING_KEYS) {
      if (key in out) out[key] = '';
    }
  }
  return out;
}

export function filterImportedSettings(settings = {}) {
  const out = {};
  for (const [k, v] of Object.entries(settings || {})) {
    if (SENSITIVE_SETTING_KEYS.has(k) && (v === '' || v === null || v === undefined)) {
      continue;
    }
    out[k] = v;
  }
  return out;
}

export function safeParseStringArray(raw) {
  if (Array.isArray(raw)) {
    return raw.map((x) => String(x || '').trim()).filter(Boolean);
  }
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map((x) => String(x || '').trim()).filter(Boolean) : [];
  } catch {
    return [];
  }
}
