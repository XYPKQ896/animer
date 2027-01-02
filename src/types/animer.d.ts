import type { IncomingMessage, ServerResponse } from 'node:http';
import type { URL } from 'node:url';

export interface HttpError extends Error {
  statusCode?: number;
  code?: string;
}

export interface AnimerResponse extends ServerResponse {
  _animerCorsOrigin?: string;
}

export type RouteHandler = (
  req: IncomingMessage,
  res: AnimerResponse,
  urlObj: URL
) => Promise<boolean>;

export interface Logger {
  logDir: string;
  logPath: string;
  info(scope: string, message: string, meta?: unknown): void;
  warn(scope: string, message: string, meta?: unknown): void;
  error(scope: string, message: string, meta?: unknown): void;
  readTail(maxLines?: number, maxBytesToRead?: number): { lines: string[]; fileSize: number; logPath: string; logDir: string };
  clearLogs(): void;
}

export interface AppCodeSignInfo {
  signed: boolean;
  signatureType: 'unsigned' | 'adhoc' | 'developer-id' | 'formal' | 'unknown' | 'unavailable';
  isAdHoc: boolean;
  isFormalSigned: boolean;
  authority: string;
  teamIdentifier: string;
  hasHardenedRuntime: boolean;
}

export interface AnimerConfig {
  appName: string;
  version: string;
  host: string;
  port: number;
  apiToken: string;
  allowPrivateUpstream: boolean;
  imageDiskMaxBytes: number;
  imageDiskMaxItems: number;
  imageDiskTtlMs: number;
  rootDir: string;
  publicDir: string;
  assetsDir: string;
  builtinSourcesDir: string;
  userSourcesDir: string;
  dataDir: string;
  dbPath: string;
  jsonFallbackPath: string;
  keychainService: string;
  icloudBackupDir: string;
  appBundlePath: string;
  detectAppSignature: ((bundlePath: string) => AppCodeSignInfo) | null;
  ipcSocketDir: string;
  externalPlayerPollIntervalMs: number;
  externalPlayerStartupTimeoutMs: number;
  parentPid: number;
  arch?: string;
  bangumiBaseUrl: string;
  githubApiBase: string;
  bangumiUserAgent: string;
  dandanplayBaseUrl: string;
  bilibiliApiBase: string;
  bilibiliCommentBase: string;
  bilibiliWebBase: string;
  animekoApiBases: string[];
  tencentSearchBase: string;
  tencentEpisodesBase: string;
  tencentDanmakuBase: string;
  iqiyiSearchBase: string;
  iqiyiEpisodesBase: string;
  iqiyiDecodeBase: string;
  iqiyiVideoInfoBase: string;
  iqiyiDanmakuBase: string;
  bahamutApiBase: string;
  bahamutWebBase: string;
  envDandanplayAppId: string;
  envDandanplayAppSecret: string;
  envBangumiToken: string;
}

export interface AnimerSettings {
  danmakuProvider: string;
  dandanplayBaseUrl: string;
  dandanplayAppId: string;
  dandanplayAppSecret: string;
  danmakuChConvert: number;
  danmakuSourceBilibili: boolean;
  danmakuSourceAnimeko: boolean;
  danmakuSourceTencent: boolean;
  danmakuSourceIqiyi: boolean;
  danmakuSourceGamer: boolean;
  danmakuSourceDandan: boolean;
  danmakuSourceOther: boolean;
  bangumiToken: string;
  externalPlayerMode: string;
  iinaPath: string;
  mpvPath: string;
  skipOpSeconds: number;
  showSkipOpPill: boolean;
  autoSkipEdSeconds: number;
  playerVolume: number;
  playerMuted: boolean;
  playerPlaybackRate: number;
  autoPlayNext: boolean;
  autoSourceFailover: boolean;
  autoTrackFavorites: boolean;
  danmakuEnabled: boolean;
  danmakuOpacity: number;
  danmakuFontSize: number;
  danmakuFontWeight: number;
  danmakuStrokeWidth: number;
  danmakuLineHeight: number;
  danmakuDuration: number;
  danmakuStaticDuration: number;
  danmakuSpeed: number;
  danmakuArea: number;
  danmakuSafeArea: boolean;
  danmakuMassiveMode: boolean;
  danmakuHideScroll: boolean;
  danmakuHideTop: boolean;
  danmakuHideBottom: boolean;
  danmakuDisableColor: boolean;
  danmakuFollowSpeed: boolean;
  danmakuAutoScaleFont: boolean;
  danmakuMerge: boolean;
  danmakuMergeWindowSec: number;
  danmakuHeatmapEnabled: boolean;
  danmakuShieldRules: string[];
  danmakuSearchHistory: string[];
  danmakuDensity: number;
  superResMode: string;
  superResStrength: number;
  superResDenoise: number;
  superResVivid: boolean;
  superResExternalSync: boolean;
  audioMode: string;
  audioBoost: number;
  audioLoudnessNorm: boolean;
  audioClarity: number;
  audioSpatial: number;
  audioEqGains: number[];
  audioEqCustomized: boolean;
  audioExternalSync: boolean;
  subtitleEnabled: boolean;
  subtitleFontSize: number;
  subtitleBottomOffset: number;
  subtitleBgOpacity: number;
  subtitleColor: string;
  subtitleRespectAssStyle: boolean;
  subtitleExternalSync: boolean;
  bangumiAutoSync: boolean;
  bangumiSyncEpisodes: boolean;
  bangumiLastSyncAt: number;
  bangumiUsername: string;
  useKeychain: boolean;
  allowScriptPlugins: boolean;
  sourcePatrolEnabled: boolean;
  sourcePatrolIntervalMinutes: number;
  sourceAutoDisableThreshold: number;
  sourcePatrolLastRunAt: number;
  episodeWatchEnabled: boolean;
  episodeWatchIntervalMinutes: number;
  episodeWatchLastRunAt: number;
  screenshotMode: string;
  screenshotSaveToDisk: boolean;
  screenshotDir: string;
  icloudAutoBackup: boolean;
  icloudBackupDir: string;
  icloudSyncCustomSources: boolean;
  icloudLastBackupAt: number;
  icloudLastRestoreAt: number;
  useCdnHlsFallback: boolean;
  autoCheckUpdates: boolean;
  updateRepo: string;
  updateMirrorPrefix: string;
  updateManifestUrl: string;
  [key: string]: any;
}

export interface FavoriteRecord {
  anime_id: string;
  title: string;
  title_cn: string;
  cover: string;
  score: number;
  total_eps: number;
  air_date: string;
  status: string;
  added_at: number;
  updated_at: number;
}

export interface WatchHistoryRecord {
  anime_id: string;
  episode_number: number;
  episode_title: string;
  anime_title: string;
  anime_title_cn: string;
  cover: string;
  source_id: string;
  source_name: string;
  route_name: string;
  stream_url: string;
  position_sec: number;
  duration_sec: number;
  updated_at: number;
}

export interface WatchActivityRecord {
  date_key: string;
  anime_id: string;
  episode_number: number;
  watched_sec: number;
  hour_bucket: number;
  updated_at: number;
}

export interface SubjectMetaRecord {
  anime_id: string;
  title: string;
  title_cn: string;
  cover: string;
  score: number;
  total_eps: number;
  air_date: string;
  tags: string[];
  studios: string[];
  updated_at: number;
}

export interface SourceStateRecord {
  source_id: string;
  enabled: boolean;
  priority: number;
  last_status: string;
  last_latency_ms: number;
  last_checked_at: number | null;
  last_error: string;
  consecutive_failures: number;
}

export interface SkipMarkersRecord {
  anime_id: string;
  op_start: number;
  op_end: number;
  ed_start: number;
  ed_duration: number;
  auto_skip_op: boolean;
  auto_skip_ed: boolean;
  updated_at: number;
}

export interface OfflineEpisodeRecord {
  cache_id: string;
  anime_id: string;
  episode_number: number;
  anime_title: string;
  episode_title: string;
  cover: string;
  source_name: string;
  stream_type: string;
  status: string;
  total_bytes: number;
  downloaded_bytes: number;
  total_segments: number;
  downloaded_segments: number;
  danmaku_count: number;
  entry_file: string;
  error_message: string;
  created_at: number;
  updated_at: number;
}

export interface EpisodeWatchRecord {
  anime_id: string;
  last_known_ep: number;
  last_notified_ep: number;
  last_checked_at: number;
  last_notified_at: number;
  source_id: string;
  route_name: string;
  has_unread_update: boolean;
  updated_at: number;
}

export interface AnimerStore {
  dbPath: string;
  engine: 'sqlite' | 'json-fallback' | string;
  attachSecretStore(secretStore: any): void;
  listFavorites(status?: string | null): FavoriteRecord[];
  getFavorite(animeId: string): FavoriteRecord | null;
  upsertFavorite(item: Record<string, any>): FavoriteRecord;
  deleteFavorite(animeId: string): boolean;
  listHistory(limit?: number, latestPerAnime?: boolean): WatchHistoryRecord[];
  getAnimeProgress(animeId: string): WatchHistoryRecord[];
  getEpisodeProgress(animeId: string, episodeNumber: number): WatchHistoryRecord | null;
  upsertProgress(entry: Record<string, any>): WatchHistoryRecord | null;
  deleteHistoryItem(animeId: string, episodeNumber?: number | null): boolean;
  clearHistory(): void;
  listWatchActivity(startDateKey?: string): WatchActivityRecord[];
  upsertWatchActivity(
    row: Partial<WatchActivityRecord> & { anime_id: string; episode_number?: number; watched_sec: number },
    opts?: { mode?: 'add' | 'max' }
  ): WatchActivityRecord | null;
  getSubjectMeta(animeId: string): SubjectMetaRecord | null;
  listSubjectMeta(): SubjectMetaRecord[];
  upsertSubjectMeta(meta: Record<string, any>): SubjectMetaRecord | null;
  listSourceStates(): Record<string, SourceStateRecord>;
  getSourceState(sourceId: string): SourceStateRecord | null;
  upsertSourceState(state: Partial<SourceStateRecord> & { source_id: string }): SourceStateRecord;
  getDanmakuBinding(animeId: string, episodeNumber: number): any;
  upsertDanmakuBinding(binding: Record<string, any>): any;
  deleteDanmakuBindingsForAnime(animeId: string): boolean | void;
  getDanmakuSeriesBinding(animeId: string): any;
  upsertDanmakuSeriesBinding(binding: Record<string, any>): any;
  deleteDanmakuSeriesBinding(animeId: string): boolean | void;
  getAnimeSourceBinding(animeId: string): any;
  upsertAnimeSourceBinding(binding: Record<string, any>): any;
  deleteAnimeSourceBinding(animeId: string): boolean;
  getAnimeSkipMarkers(animeId: string): SkipMarkersRecord | null;
  listAnimeSkipMarkers(): SkipMarkersRecord[];
  upsertAnimeSkipMarkers(row: Record<string, any>): SkipMarkersRecord | null;
  deleteAnimeSkipMarkers(animeId: string): boolean;
  getOfflineEpisode(cacheId: string): OfflineEpisodeRecord | null;
  getOfflineEpisodeByAnimeEp(animeId: string, episodeNumber: number): OfflineEpisodeRecord | null;
  listOfflineEpisodes(animeId?: string): OfflineEpisodeRecord[];
  upsertOfflineEpisode(row: Record<string, any>): OfflineEpisodeRecord | null;
  deleteOfflineEpisode(cacheId: string): boolean;
  getEpisodeWatchState(animeId: string): EpisodeWatchRecord | null;
  listEpisodeWatchStates(): EpisodeWatchRecord[];
  upsertEpisodeWatchState(row: Record<string, any>): EpisodeWatchRecord | null;
  deleteEpisodeWatchState(animeId: string): boolean;
  getSettings(): AnimerSettings;
  updateSettings(patch: Record<string, any>): AnimerSettings;
  getCache(cacheKey: string): any;
  getCacheEntry(
    cacheKey: string,
    opts?: { allowExpired?: boolean }
  ): { payload: any; expired: boolean; expiresAt: number; updatedAt: number } | null;
  listCacheEntriesByPrefix(prefix: string): Array<{ cacheKey: string; payload: any; updatedAt: number }>;
  setCache(cacheKey: string, payload: any, ttlMs?: number): void;
  clearCache(prefix?: string): void;
  pruneExpiredCache?(opts?: { graceMs?: number; maxRows?: number }): { deletedExpired: number; deletedOverflow: number; remaining: number };
  getCacheStats?(): Record<string, any>;
  optimize?(): void;
  exportAll(opts?: { includeSecrets?: boolean }): Record<string, any>;
  importAll(bundle: Record<string, any>): void;
  mergeAll(bundle: Record<string, any>, opts?: { preserveLocalSettingKeys?: string[] }): Record<string, any>;
  close(): void;
}

export interface M3u8InspectResult {
  isMaster: boolean;
  isVod: boolean;
  bestVariantUrl: string;
  auxUrls: string[];
  segments: string[];
}

export interface ProxySession {
  token: string;
  url: string;
  headers: Record<string, string>;
  type: string;
  title: string;
  isHls: boolean;
  createdAt: number;
  mediaPlaylists: Map<string, { buf: Buffer; cachedAt: number }>;
  segmentUrls: string[];
  segmentIndexMap: Map<string, number>;
  auxUrls: Set<string>;
  lastRequestedSegIdx: number;
  prewarmStarted: boolean;
}

export interface ProxyService {
  registerSession(opts: { url: string; headers?: Record<string, string>; type?: string; title?: string }): {
    token: string;
    proxyPath: string;
    isHls: boolean;
  };
  getSession(token: string): ProxySession | null;
  prewarmSession(token: string): { ok: boolean; warming: boolean; reason?: string };
  handleStreamProxy(req: IncomingMessage, res: AnimerResponse, urlObj: URL): Promise<void>;
  handleImageProxy(req: IncomingMessage, res: AnimerResponse, urlObj: URL): Promise<void>;
  getImageCacheStats(): Record<string, any>;
  rewriteM3u8(content: string, baseUpstreamUrl: string, proxyBasePath: string): string;
  clearImageCache(): void | Promise<any>;
  pruneDiskImageCache(): Promise<Record<string, any>>;
  clearStreamCache(): void;
  close(): void;
}

export interface ExternalPlayerTracking {
  animeId: string;
  episodeNumber: number;
  episodeTitle?: string;
  animeTitle?: string;
  animeTitleCn?: string;
  cover?: string;
  sourceId?: string;
  sourceName?: string;
  routeName?: string;
  streamUrl?: string;
  totalEpisodes?: number;
}

export interface ExternalPlayerLaunchOptions {
  player: 'iina' | 'mpv' | string;
  proxyUrl?: string;
  rawUrl?: string;
  headers?: Record<string, string>;
  title?: string;
  startSec?: number;
  mode?: string | null;
  superResMode?: string | null;
  audioConfig?: Record<string, any> | false | null;
  subtitle?: { name?: string; format?: string; content: string; offsetSec?: number } | null;
  ipcSocketPath?: string;
  tracking?: ExternalPlayerTracking | null;
}

export interface ExternalPlayerLaunchSpec {
  ok: boolean;
  notInstalled?: boolean;
  player?: string;
  command?: string;
  args?: string[];
  playUrl: string;
  method?: 'cli' | 'url-scheme';
  superResShader?: string | null;
  audioFilter?: string | null;
  subtitleFile?: string | null;
  ipcSocketPath?: string | null;
  message?: string;
  installHint?: string;
}

export interface MpvIpcQueryResult {
  connected: boolean;
  errorCode?: string;
  error?: string;
  values: Record<string, any>;
  errors: Record<string, string>;
}

export interface ExternalPlayerSessionSummary {
  sessionId: string;
  player: string;
  animeId: string;
  episodeNumber: number;
  socketPath: string;
  startedAt: number;
  everConnected: boolean;
  lastSavedPos: number;
  lastSavedDur: number;
  pushedCompleted: boolean;
}

export interface ExternalPlayerService {
  detectPlayers(force?: boolean): Record<string, any>;
  buildLaunchSpec(options: ExternalPlayerLaunchOptions): ExternalPlayerLaunchSpec;
  launch(options: ExternalPlayerLaunchOptions): Record<string, any>;
  getActiveSessions(): ExternalPlayerSessionSummary[];
  revealDirectory(dirPath: string): { ok: boolean; path?: string; message?: string };
  close(): void;
}

export interface UpdateSelectionResult {
  updateKind: 'delta' | 'full';
  downloadUrl: string;
  assetName: string;
  assetSize: number;
  sha256: string;
  fullDownloadUrl: string;
  fullAssetName: string;
  fullAssetSize: number;
  fullSha256: string;
  deltaAvailable: boolean;
  deltaEligible: boolean;
  swiftChanged: boolean;
  formalSigned: boolean;
  deltaBlockedReason: string;
  arch: 'arm64' | 'x64';
}

export interface UpdateStatus {
  status: string;
  currentVersion: string;
  installMode: 'macos-app' | 'portable-dir' | string;
  bundlePath: string;
  signatureType: string;
  isFormalSigned: boolean;
  latest: Record<string, any> | null;
  progress: number;
  downloadedBytes: number;
  totalBytes: number;
  message: string;
  error: string;
  lastCheckedAt: number | null;
  stagedReady: boolean;
  stagedVersion: string;
  stagedSource: string;
  stagedSha256Verified: boolean;
}

export interface UpdaterService {
  getStatus(): UpdateStatus;
  checkForUpdates(overrides?: Record<string, any>): Promise<UpdateStatus>;
  downloadAndStage(opts?: Record<string, any>): Promise<UpdateStatus>;
  stageUploadedBuffer(buffer: Buffer, fileName?: string): UpdateStatus;
  applyStagedUpdate(opts?: { dryRun?: boolean }): Record<string, any>;
  cleanupStaged(): void;
}
