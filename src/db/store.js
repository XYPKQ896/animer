import fs from 'node:fs';
import path from 'node:path';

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

export function toLocalDateKey(ts = Date.now()) {
  const d = new Date(Number(ts) || Date.now());
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function redactSettingsForExport(settings = {}, includeSecrets = false) {
  const out = { ...settings };
  if (!includeSecrets) {
    for (const key of SENSITIVE_SETTING_KEYS) {
      if (key in out) out[key] = '';
    }
  }
  return out;
}

function filterImportedSettings(settings = {}) {
  const out = {};
  for (const [k, v] of Object.entries(settings || {})) {
    if (SENSITIVE_SETTING_KEYS.has(k) && (v === '' || v === null || v === undefined)) {
      continue;
    }
    out[k] = v;
  }
  return out;
}

let sqliteModule = null;
try {
  // Node 22.5+ ships built-in node:sqlite (zero native compilation needed on Apple Silicon!)
  sqliteModule = await import('node:sqlite');
} catch {
  sqliteModule = null;
}

class SqliteBackend {
  constructor(dbPath) {
    const { DatabaseSync } = sqliteModule;
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.dbPath = dbPath;
    this.engine = 'sqlite';
    this._secretStore = null;
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.initSchema();
  }

  initSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS favorites (
        anime_id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        title_cn TEXT DEFAULT '',
        cover TEXT DEFAULT '',
        score REAL DEFAULT 0,
        total_eps INTEGER DEFAULT 0,
        air_date TEXT DEFAULT '',
        status TEXT NOT NULL DEFAULT 'watching',
        added_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS watch_history (
        anime_id TEXT NOT NULL,
        episode_number REAL NOT NULL,
        episode_title TEXT DEFAULT '',
        anime_title TEXT DEFAULT '',
        anime_title_cn TEXT DEFAULT '',
        cover TEXT DEFAULT '',
        source_id TEXT DEFAULT '',
        source_name TEXT DEFAULT '',
        route_name TEXT DEFAULT '',
        stream_url TEXT DEFAULT '',
        position_sec REAL NOT NULL DEFAULT 0,
        duration_sec REAL NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (anime_id, episode_number)
      );

      CREATE INDEX IF NOT EXISTS idx_watch_history_updated
        ON watch_history (updated_at DESC);

      CREATE TABLE IF NOT EXISTS watch_activity (
        date_key TEXT NOT NULL,
        anime_id TEXT NOT NULL,
        episode_number REAL NOT NULL,
        watched_sec REAL NOT NULL DEFAULT 0,
        hour_bucket INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (date_key, anime_id, episode_number)
      );

      CREATE INDEX IF NOT EXISTS idx_watch_activity_date
        ON watch_activity (date_key DESC);

      CREATE TABLE IF NOT EXISTS source_states (
        source_id TEXT PRIMARY KEY,
        enabled INTEGER NOT NULL DEFAULT 1,
        priority INTEGER NOT NULL DEFAULT 100,
        health_status TEXT NOT NULL DEFAULT 'unknown',
        latency_ms INTEGER,
        last_checked_at INTEGER,
        last_error TEXT DEFAULT ''
      );

      CREATE TABLE IF NOT EXISTS danmaku_bindings (
        anime_id TEXT NOT NULL,
        episode_number REAL NOT NULL,
        dandan_episode_id INTEGER NOT NULL,
        episode_key TEXT DEFAULT '',
        provider TEXT DEFAULT '',
        anime_title TEXT DEFAULT '',
        episode_title TEXT DEFAULT '',
        offset_sec REAL NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (anime_id, episode_number)
      );

      CREATE TABLE IF NOT EXISTS danmaku_series_bindings (
        anime_id TEXT PRIMARY KEY,
        provider TEXT NOT NULL DEFAULT 'dandanplay',
        remote_anime_id TEXT NOT NULL,
        anime_title TEXT DEFAULT '',
        episode_offset REAL NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS anime_source_bindings (
        anime_id TEXT PRIMARY KEY,
        source_id TEXT NOT NULL,
        source_name TEXT DEFAULT '',
        candidate_id TEXT NOT NULL,
        candidate_title TEXT DEFAULT '',
        route_name TEXT DEFAULT '',
        custom_keyword TEXT DEFAULT '',
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS api_cache (
        cache_key TEXT PRIMARY KEY,
        payload TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);

    // Idempotent schema migrations for pre-v1.6 / pre-v1.7 databases
    try {
      this.db.exec("ALTER TABLE danmaku_bindings ADD COLUMN provider TEXT DEFAULT '';");
    } catch {
      // column already exists
    }
    try {
      this.db.exec("ALTER TABLE danmaku_bindings ADD COLUMN episode_key TEXT DEFAULT '';");
    } catch {
      // column already exists
    }
  }

  // ---- Favorites ----
  listFavorites(status = null) {
    if (status && status !== 'all') {
      return this.db
        .prepare('SELECT * FROM favorites WHERE status = ? ORDER BY updated_at DESC')
        .all(status);
    }
    return this.db.prepare('SELECT * FROM favorites ORDER BY updated_at DESC').all();
  }

  getFavorite(animeId) {
    return this.db.prepare('SELECT * FROM favorites WHERE anime_id = ?').get(String(animeId)) || null;
  }

  upsertFavorite(item) {
    const now = item._preserveUpdatedAt && Number(item.updated_at) > 0 ? Number(item.updated_at) : Date.now();
    const existing = this.getFavorite(item.anime_id);
    const addedAt = existing
      ? existing.added_at
      : item._preserveUpdatedAt && Number(item.added_at) > 0
        ? Number(item.added_at)
        : now;
    this.db
      .prepare(`
        INSERT INTO favorites (anime_id, title, title_cn, cover, score, total_eps, air_date, status, added_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(anime_id) DO UPDATE SET
          title = excluded.title,
          title_cn = excluded.title_cn,
          cover = excluded.cover,
          score = excluded.score,
          total_eps = excluded.total_eps,
          air_date = excluded.air_date,
          status = excluded.status,
          updated_at = excluded.updated_at
      `)
      .run(
        String(item.anime_id),
        String(item.title || ''),
        String(item.title_cn || ''),
        String(item.cover || ''),
        Number(item.score || 0),
        Number(item.total_eps || 0),
        String(item.air_date || ''),
        String(item.status || 'watching'),
        addedAt,
        now
      );
    return this.getFavorite(item.anime_id);
  }

  deleteFavorite(animeId) {
    const res = this.db.prepare('DELETE FROM favorites WHERE anime_id = ?').run(String(animeId));
    return res.changes > 0;
  }

  // ---- Watch History & Resume ----
  listHistory(limit = 50, latestPerAnime = false) {
    if (latestPerAnime) {
      return this.db
        .prepare(`
          SELECT wh.*
          FROM watch_history wh
          INNER JOIN (
            SELECT anime_id, MAX(updated_at) AS max_updated
            FROM watch_history
            GROUP BY anime_id
          ) latest
          ON wh.anime_id = latest.anime_id AND wh.updated_at = latest.max_updated
          ORDER BY wh.updated_at DESC
          LIMIT ?
        `)
        .all(Number(limit));
    }
    return this.db
      .prepare('SELECT * FROM watch_history ORDER BY updated_at DESC LIMIT ?')
      .all(Number(limit));
  }

  getAnimeProgress(animeId) {
    return this.db
      .prepare('SELECT * FROM watch_history WHERE anime_id = ? ORDER BY episode_number ASC')
      .all(String(animeId));
  }

  getEpisodeProgress(animeId, episodeNumber) {
    return (
      this.db
        .prepare('SELECT * FROM watch_history WHERE anime_id = ? AND episode_number = ?')
        .get(String(animeId), Number(episodeNumber)) || null
    );
  }

  listAllHistory() {
    return this.db.prepare('SELECT * FROM watch_history ORDER BY updated_at DESC').all();
  }

  listWatchActivity(sinceDateKey = '') {
    if (sinceDateKey) {
      return this.db
        .prepare('SELECT * FROM watch_activity WHERE date_key >= ? ORDER BY date_key ASC, updated_at ASC')
        .all(String(sinceDateKey));
    }
    return this.db.prepare('SELECT * FROM watch_activity ORDER BY date_key ASC, updated_at ASC').all();
  }

  upsertWatchActivity(row, { mode = 'add' } = {}) {
    const dateKey = String(row.date_key || toLocalDateKey(row.updated_at || Date.now()));
    const animeId = String(row.anime_id || '');
    const epNum = Number(row.episode_number || 0);
    const sec = Math.max(0, Number(row.watched_sec || 0));
    if (!animeId || !dateKey || sec <= 0) return null;
    const hourBucket = Math.max(0, Math.min(23, Number(row.hour_bucket ?? new Date(row.updated_at || Date.now()).getHours()) || 0));
    const updatedAt = Number(row.updated_at || Date.now());
    const sql =
      mode === 'max'
        ? `
          INSERT INTO watch_activity (date_key, anime_id, episode_number, watched_sec, hour_bucket, updated_at)
          VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(date_key, anime_id, episode_number) DO UPDATE SET
            watched_sec = MAX(watch_activity.watched_sec, excluded.watched_sec),
            hour_bucket = CASE WHEN excluded.updated_at >= watch_activity.updated_at THEN excluded.hour_bucket ELSE watch_activity.hour_bucket END,
            updated_at = MAX(watch_activity.updated_at, excluded.updated_at)
        `
        : `
          INSERT INTO watch_activity (date_key, anime_id, episode_number, watched_sec, hour_bucket, updated_at)
          VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(date_key, anime_id, episode_number) DO UPDATE SET
            watched_sec = watch_activity.watched_sec + excluded.watched_sec,
            hour_bucket = excluded.hour_bucket,
            updated_at = excluded.updated_at
        `;
    this.db.prepare(sql).run(dateKey, animeId, epNum, sec, hourBucket, updatedAt);
    return (
      this.db
        .prepare('SELECT * FROM watch_activity WHERE date_key = ? AND anime_id = ? AND episode_number = ?')
        .get(dateKey, animeId, epNum) || null
    );
  }

  upsertProgress(entry) {
    const now = entry._preserveUpdatedAt && Number(entry.updated_at) > 0 ? Number(entry.updated_at) : Date.now();
    const prev = this.getEpisodeProgress(entry.anime_id, entry.episode_number);
    const newPos = Math.max(0, Number(entry.position_sec || 0));
    const newDur = Math.max(0, Number(entry.duration_sec || 0));
    this.db
      .prepare(`
        INSERT INTO watch_history (
          anime_id, episode_number, episode_title, anime_title, anime_title_cn, cover,
          source_id, source_name, route_name, stream_url, position_sec, duration_sec, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(anime_id, episode_number) DO UPDATE SET
          episode_title = CASE WHEN excluded.episode_title != '' THEN excluded.episode_title ELSE watch_history.episode_title END,
          anime_title = CASE WHEN excluded.anime_title != '' THEN excluded.anime_title ELSE watch_history.anime_title END,
          anime_title_cn = CASE WHEN excluded.anime_title_cn != '' THEN excluded.anime_title_cn ELSE watch_history.anime_title_cn END,
          cover = CASE WHEN excluded.cover != '' THEN excluded.cover ELSE watch_history.cover END,
          source_id = CASE WHEN excluded.source_id != '' THEN excluded.source_id ELSE watch_history.source_id END,
          source_name = CASE WHEN excluded.source_name != '' THEN excluded.source_name ELSE watch_history.source_name END,
          route_name = CASE WHEN excluded.route_name != '' THEN excluded.route_name ELSE watch_history.route_name END,
          stream_url = CASE WHEN excluded.stream_url != '' THEN excluded.stream_url ELSE watch_history.stream_url END,
          position_sec = excluded.position_sec,
          duration_sec = CASE WHEN excluded.duration_sec > 0 THEN excluded.duration_sec ELSE watch_history.duration_sec END,
          updated_at = excluded.updated_at
      `)
      .run(
        String(entry.anime_id),
        Number(entry.episode_number),
        String(entry.episode_title || ''),
        String(entry.anime_title || ''),
        String(entry.anime_title_cn || ''),
        String(entry.cover || ''),
        String(entry.source_id || ''),
        String(entry.source_name || ''),
        String(entry.route_name || ''),
        String(entry.stream_url || ''),
        newPos,
        newDur,
        now
      );

    if (!entry._skipActivity) {
      let deltaSec = 0;
      if (prev) {
        const diff = newPos - Number(prev.position_sec || 0);
        if (diff > 0 && diff <= 120) deltaSec = diff;
      } else if (newPos > 0) {
        deltaSec = Math.min(newPos, 120);
      }
      if (deltaSec > 0) {
        this.upsertWatchActivity(
          {
            date_key: toLocalDateKey(now),
            anime_id: entry.anime_id,
            episode_number: entry.episode_number,
            watched_sec: deltaSec,
            hour_bucket: new Date(now).getHours(),
            updated_at: now,
          },
          { mode: 'add' }
        );
      }
    }

    return this.getEpisodeProgress(entry.anime_id, entry.episode_number);
  }

  deleteHistoryItem(animeId, episodeNumber = null) {
    if (episodeNumber !== null && episodeNumber !== undefined) {
      const res = this.db
        .prepare('DELETE FROM watch_history WHERE anime_id = ? AND episode_number = ?')
        .run(String(animeId), Number(episodeNumber));
      return res.changes > 0;
    }
    const res = this.db.prepare('DELETE FROM watch_history WHERE anime_id = ?').run(String(animeId));
    return res.changes > 0;
  }

  clearHistory() {
    this.db.exec('DELETE FROM watch_history');
  }

  // ---- Source States ----
  listSourceStates() {
    const rows = this.db.prepare('SELECT * FROM source_states').all();
    const map = {};
    for (const row of rows) {
      map[row.source_id] = {
        ...row,
        enabled: Boolean(row.enabled),
      };
    }
    return map;
  }

  getSourceState(sourceId) {
    const row = this.db.prepare('SELECT * FROM source_states WHERE source_id = ?').get(String(sourceId));
    if (!row) return null;
    return { ...row, enabled: Boolean(row.enabled) };
  }

  upsertSourceState(sourceId, patch = {}) {
    const existing = this.getSourceState(sourceId) || {
      source_id: String(sourceId),
      enabled: true,
      priority: 100,
      health_status: 'unknown',
      latency_ms: null,
      last_checked_at: null,
      last_error: '',
    };
    const merged = {
      source_id: String(sourceId),
      enabled: patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : existing.enabled ? 1 : 0,
      priority: patch.priority !== undefined ? Number(patch.priority) : existing.priority,
      health_status: patch.health_status !== undefined ? String(patch.health_status) : existing.health_status,
      latency_ms: patch.latency_ms !== undefined ? patch.latency_ms : existing.latency_ms,
      last_checked_at: patch.last_checked_at !== undefined ? patch.last_checked_at : existing.last_checked_at,
      last_error: patch.last_error !== undefined ? String(patch.last_error || '') : existing.last_error,
    };
    this.db
      .prepare(`
        INSERT INTO source_states (source_id, enabled, priority, health_status, latency_ms, last_checked_at, last_error)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(source_id) DO UPDATE SET
          enabled = excluded.enabled,
          priority = excluded.priority,
          health_status = excluded.health_status,
          latency_ms = excluded.latency_ms,
          last_checked_at = excluded.last_checked_at,
          last_error = excluded.last_error
      `)
      .run(
        merged.source_id,
        merged.enabled,
        merged.priority,
        merged.health_status,
        merged.latency_ms,
        merged.last_checked_at,
        merged.last_error
      );
    return this.getSourceState(sourceId);
  }

  deleteSourceState(sourceId) {
    this.db.prepare('DELETE FROM source_states WHERE source_id = ?').run(String(sourceId));
  }

  // ---- Danmaku Bindings ----
  getDanmakuBinding(animeId, episodeNumber) {
    return (
      this.db
        .prepare('SELECT * FROM danmaku_bindings WHERE anime_id = ? AND episode_number = ?')
        .get(String(animeId), Number(episodeNumber)) || null
    );
  }

  upsertDanmakuBinding(binding) {
    const now = Date.now();
    const numericId = Number.isFinite(Number(binding.dandan_episode_id)) ? Number(binding.dandan_episode_id) : 0;
    const epKey = String(
      binding.episode_key ||
        (binding.dandan_episode_id !== undefined && binding.dandan_episode_id !== null
          ? Number.isFinite(Number(binding.dandan_episode_id))
            ? Math.abs(Number(binding.dandan_episode_id))
            : binding.dandan_episode_id
          : '')
    );
    this.db
      .prepare(`
        INSERT INTO danmaku_bindings (anime_id, episode_number, dandan_episode_id, episode_key, provider, anime_title, episode_title, offset_sec, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(anime_id, episode_number) DO UPDATE SET
          dandan_episode_id = excluded.dandan_episode_id,
          episode_key = excluded.episode_key,
          provider = excluded.provider,
          anime_title = excluded.anime_title,
          episode_title = excluded.episode_title,
          offset_sec = excluded.offset_sec,
          updated_at = excluded.updated_at
      `)
      .run(
        String(binding.anime_id),
        Number(binding.episode_number),
        numericId,
        epKey,
        String(binding.provider || ''),
        String(binding.anime_title || ''),
        String(binding.episode_title || ''),
        Number(binding.offset_sec || 0),
        now
      );
    return this.getDanmakuBinding(binding.anime_id, binding.episode_number);
  }

  deleteDanmakuBindingsForAnime(animeId) {
    this.db.prepare('DELETE FROM danmaku_bindings WHERE anime_id = ?').run(String(animeId));
  }

  // ---- Series-Level Sticky Danmaku Bindings (Kazumi cross-episode source persistence) ----
  getDanmakuSeriesBinding(animeId) {
    if (!animeId) return null;
    return (
      this.db
        .prepare('SELECT * FROM danmaku_series_bindings WHERE anime_id = ?')
        .get(String(animeId)) || null
    );
  }

  upsertDanmakuSeriesBinding(binding) {
    const now = Date.now();
    this.db
      .prepare(`
        INSERT INTO danmaku_series_bindings (anime_id, provider, remote_anime_id, anime_title, episode_offset, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(anime_id) DO UPDATE SET
          provider = excluded.provider,
          remote_anime_id = excluded.remote_anime_id,
          anime_title = excluded.anime_title,
          episode_offset = excluded.episode_offset,
          updated_at = excluded.updated_at
      `)
      .run(
        String(binding.anime_id),
        String(binding.provider || 'dandanplay'),
        String(binding.remote_anime_id),
        String(binding.anime_title || ''),
        Number(binding.episode_offset || 0),
        now
      );
    return this.getDanmakuSeriesBinding(binding.anime_id);
  }

  deleteDanmakuSeriesBinding(animeId) {
    this.db.prepare('DELETE FROM danmaku_series_bindings WHERE anime_id = ?').run(String(animeId));
  }

  // ---- Per-Anime Sticky Source Bindings ----
  getAnimeSourceBinding(animeId) {
    if (!animeId) return null;
    return (
      this.db
        .prepare('SELECT * FROM anime_source_bindings WHERE anime_id = ?')
        .get(String(animeId)) || null
    );
  }

  upsertAnimeSourceBinding(binding) {
    const now = Date.now();
    this.db
      .prepare(`
        INSERT INTO anime_source_bindings (
          anime_id, source_id, source_name, candidate_id, candidate_title, route_name, custom_keyword, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(anime_id) DO UPDATE SET
          source_id = excluded.source_id,
          source_name = excluded.source_name,
          candidate_id = excluded.candidate_id,
          candidate_title = excluded.candidate_title,
          route_name = excluded.route_name,
          custom_keyword = excluded.custom_keyword,
          updated_at = excluded.updated_at
      `)
      .run(
        String(binding.anime_id),
        String(binding.source_id),
        String(binding.source_name || ''),
        String(binding.candidate_id),
        String(binding.candidate_title || ''),
        String(binding.route_name || ''),
        String(binding.custom_keyword || ''),
        now
      );
    return this.getAnimeSourceBinding(binding.anime_id);
  }

  deleteAnimeSourceBinding(animeId) {
    const res = this.db.prepare('DELETE FROM anime_source_bindings WHERE anime_id = ?').run(String(animeId));
    return res.changes > 0;
  }

  // ---- API Cache ----
  getCacheEntry(cacheKey, { allowExpired = false } = {}) {
    const row = this.db
      .prepare('SELECT payload, expires_at, updated_at FROM api_cache WHERE cache_key = ?')
      .get(String(cacheKey));
    if (!row) return null;
    const expired = row.expires_at < Date.now();
    if (expired && !allowExpired) {
      this.db.prepare('DELETE FROM api_cache WHERE cache_key = ?').run(String(cacheKey));
      return null;
    }
    try {
      return {
        payload: JSON.parse(row.payload),
        expired,
        expiresAt: row.expires_at,
        updatedAt: row.updated_at,
      };
    } catch {
      return null;
    }
  }

  getCache(cacheKey) {
    const entry = this.getCacheEntry(cacheKey, { allowExpired: false });
    return entry ? entry.payload : null;
  }

  setCache(cacheKey, payload, ttlMs) {
    const now = Date.now();
    this.db
      .prepare(`
        INSERT INTO api_cache (cache_key, payload, expires_at, updated_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(cache_key) DO UPDATE SET
          payload = excluded.payload,
          expires_at = excluded.expires_at,
          updated_at = excluded.updated_at
      `)
      .run(String(cacheKey), JSON.stringify(payload), now + ttlMs, now);
  }

  clearCache(prefix = '') {
    if (prefix) {
      this.db.prepare('DELETE FROM api_cache WHERE cache_key LIKE ?').run(`${prefix}%`);
    } else {
      this.db.exec('DELETE FROM api_cache');
    }
  }

  listCacheEntriesByPrefix(prefix = '') {
    const rows = prefix
      ? this.db
          .prepare('SELECT cache_key, payload, updated_at FROM api_cache WHERE cache_key LIKE ?')
          .all(`${prefix}%`)
      : this.db.prepare('SELECT cache_key, payload, updated_at FROM api_cache').all();
    const out = [];
    for (const row of rows) {
      try {
        out.push({
          cacheKey: row.cache_key,
          payload: JSON.parse(row.payload),
          updatedAt: Number(row.updated_at || 0),
        });
      } catch {
        // ignore malformed cache rows
      }
    }
    return out;
  }

  // ---- Settings & Optional Secret Store (macOS Keychain) ----
  attachSecretStore(secretStore) {
    this._secretStore = secretStore || null;
  }

  getRawSettings() {
    const rows = this.db.prepare('SELECT key, value FROM settings').all();
    const out = { ...DEFAULT_SETTINGS };
    for (const row of rows) {
      try {
        out[row.key] = JSON.parse(row.value);
      } catch {
        out[row.key] = row.value;
      }
    }
    return out;
  }

  getSettings() {
    const out = this.getRawSettings();
    if (this._secretStore && out.useKeychain) {
      for (const key of SENSITIVE_SETTING_KEYS) {
        try {
          const secVal = this._secretStore.get(key);
          if (secVal !== null && secVal !== undefined && secVal !== '') {
            out[key] = secVal;
          }
        } catch {
          // keep fallback value if keychain read fails transiently
        }
      }
    }
    return out;
  }

  updateSettings(patch = {}) {
    const now = Date.now();
    const prevRaw = this.getRawSettings();
    const nextUseKeychain =
      patch.useKeychain !== undefined ? Boolean(patch.useKeychain) : Boolean(prevRaw.useKeychain);
    const toPersist = { ...patch };

    if (this._secretStore) {
      if (nextUseKeychain) {
        for (const key of SENSITIVE_SETTING_KEYS) {
          if (key in toPersist) {
            const val = String(toPersist[key] ?? '').trim();
            if (val) {
              this._secretStore.set(key, val);
            } else {
              this._secretStore.remove(key);
            }
            toPersist[key] = '';
          } else if (!prevRaw.useKeychain && prevRaw[key]) {
            const existingPlain = String(prevRaw[key]).trim();
            if (existingPlain) {
              this._secretStore.set(key, existingPlain);
              toPersist[key] = '';
            }
          }
        }
      } else if (prevRaw.useKeychain && !nextUseKeychain) {
        for (const key of SENSITIVE_SETTING_KEYS) {
          if (!(key in toPersist)) {
            const existingSec = this._secretStore.get(key);
            if (existingSec) {
              toPersist[key] = existingSec;
            }
          }
          this._secretStore.remove(key);
        }
      }
    }

    const stmt = this.db.prepare(`
      INSERT INTO settings (key, value, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET
        value = excluded.value,
        updated_at = excluded.updated_at
    `);
    for (const [k, v] of Object.entries(toPersist)) {
      if (v === undefined) continue;
      stmt.run(String(k), JSON.stringify(v), now);
    }
    return this.getSettings();
  }

  // ---- Export / Import / Smart Merge ----
  exportAll({ includeSecrets = false } = {}) {
    return {
      exportedAt: new Date().toISOString(),
      version: 3,
      secretsRedacted: !includeSecrets,
      favorites: this.listFavorites(),
      watch_history: this.listAllHistory(),
      watch_activity: this.listWatchActivity(),
      source_states: this.db.prepare('SELECT * FROM source_states').all(),
      danmaku_bindings: this.db.prepare('SELECT * FROM danmaku_bindings').all(),
      danmaku_series_bindings: this.db.prepare('SELECT * FROM danmaku_series_bindings').all(),
      anime_source_bindings: this.db.prepare('SELECT * FROM anime_source_bindings').all(),
      settings: redactSettingsForExport(this.getSettings(), includeSecrets),
    };
  }

  importAll(bundle) {
    if (!bundle || typeof bundle !== 'object') {
      throw new Error('Invalid backup bundle');
    }
    if (Array.isArray(bundle.favorites)) {
      for (const fav of bundle.favorites) {
        if (fav?.anime_id) this.upsertFavorite({ ...fav, _preserveUpdatedAt: true });
      }
    }
    if (Array.isArray(bundle.watch_history)) {
      for (const item of bundle.watch_history) {
        if (item?.anime_id && item?.episode_number !== undefined) {
          this.upsertProgress({ ...item, _skipActivity: true, _preserveUpdatedAt: true });
        }
      }
    }
    if (Array.isArray(bundle.watch_activity)) {
      for (const act of bundle.watch_activity) {
        if (act?.anime_id && act?.date_key) {
          this.upsertWatchActivity(act, { mode: 'max' });
        }
      }
    }
    if (Array.isArray(bundle.source_states)) {
      for (const st of bundle.source_states) {
        if (st?.source_id) this.upsertSourceState(st.source_id, st);
      }
    }
    if (Array.isArray(bundle.danmaku_bindings)) {
      for (const b of bundle.danmaku_bindings) {
        if (b?.anime_id && b?.episode_number !== undefined && (b?.episode_key || b?.dandan_episode_id)) {
          this.upsertDanmakuBinding(b);
        }
      }
    }
    if (Array.isArray(bundle.danmaku_series_bindings)) {
      for (const sb of bundle.danmaku_series_bindings) {
        if (sb?.anime_id && sb?.remote_anime_id) {
          this.upsertDanmakuSeriesBinding(sb);
        }
      }
    }
    if (Array.isArray(bundle.anime_source_bindings)) {
      for (const asb of bundle.anime_source_bindings) {
        if (asb?.anime_id && asb?.source_id && asb?.candidate_id) {
          this.upsertAnimeSourceBinding(asb);
        }
      }
    }
    if (bundle.settings && typeof bundle.settings === 'object') {
      this.updateSettings(filterImportedSettings(bundle.settings));
    }
  }

  mergeAll(
    bundle,
    {
      preserveLocalSettingKeys = [
        'useKeychain',
        'icloudBackupDir',
        'icloudLastBackupAt',
        'icloudLastRestoreAt',
        'iinaPath',
        'mpvPath',
      ],
    } = {}
  ) {
    if (!bundle || typeof bundle !== 'object') {
      throw new Error('Invalid backup bundle');
    }
    const counts = { favorites: 0, watchHistory: 0, watchActivity: 0, bindings: 0 };

    if (Array.isArray(bundle.favorites)) {
      for (const fav of bundle.favorites) {
        if (!fav?.anime_id) continue;
        const local = this.getFavorite(fav.anime_id);
        if (!local || Number(fav.updated_at || 0) > Number(local.updated_at || 0)) {
          this.upsertFavorite({ ...fav, _preserveUpdatedAt: true });
          counts.favorites += 1;
        }
      }
    }
    if (Array.isArray(bundle.watch_history)) {
      for (const item of bundle.watch_history) {
        if (!item?.anime_id || item?.episode_number === undefined) continue;
        const local = this.getEpisodeProgress(item.anime_id, item.episode_number);
        const remTs = Number(item.updated_at || 0);
        const locTs = Number(local?.updated_at || 0);
        if (!local || remTs > locTs || (remTs === locTs && Number(item.position_sec || 0) > Number(local.position_sec || 0))) {
          this.upsertProgress({ ...item, _skipActivity: true, _preserveUpdatedAt: true });
          counts.watchHistory += 1;
        }
      }
    }
    if (Array.isArray(bundle.watch_activity)) {
      for (const act of bundle.watch_activity) {
        if (act?.anime_id && act?.date_key && Number(act.watched_sec || 0) > 0) {
          this.upsertWatchActivity(act, { mode: 'max' });
          counts.watchActivity += 1;
        }
      }
    }
    if (Array.isArray(bundle.source_states)) {
      for (const st of bundle.source_states) {
        if (!st?.source_id) continue;
        const local = this.getSourceState(st.source_id);
        if (!local || Number(st.last_checked_at || 0) > Number(local.last_checked_at || 0)) {
          this.upsertSourceState(st.source_id, st);
        }
      }
    }
    if (Array.isArray(bundle.danmaku_bindings)) {
      for (const b of bundle.danmaku_bindings) {
        if (!b?.anime_id || b?.episode_number === undefined || !(b?.episode_key || b?.dandan_episode_id)) continue;
        const local = this.getDanmakuBinding(b.anime_id, b.episode_number);
        if (!local || Number(b.updated_at || 0) > Number(local.updated_at || 0)) {
          this.upsertDanmakuBinding(b);
          counts.bindings += 1;
        }
      }
    }
    if (Array.isArray(bundle.danmaku_series_bindings)) {
      for (const sb of bundle.danmaku_series_bindings) {
        if (!sb?.anime_id || !sb?.remote_anime_id) continue;
        const local = this.getDanmakuSeriesBinding(sb.anime_id);
        if (!local || Number(sb.updated_at || 0) > Number(local.updated_at || 0)) {
          this.upsertDanmakuSeriesBinding(sb);
          counts.bindings += 1;
        }
      }
    }
    if (Array.isArray(bundle.anime_source_bindings)) {
      for (const asb of bundle.anime_source_bindings) {
        if (!asb?.anime_id || !asb?.source_id || !asb?.candidate_id) continue;
        const local = this.getAnimeSourceBinding(asb.anime_id);
        if (!local || Number(asb.updated_at || 0) > Number(local.updated_at || 0)) {
          this.upsertAnimeSourceBinding(asb);
          counts.bindings += 1;
        }
      }
    }
    if (bundle.settings && typeof bundle.settings === 'object') {
      const skip = new Set(preserveLocalSettingKeys);
      const filtered = filterImportedSettings(bundle.settings);
      const mergedSettings = {};
      for (const [k, v] of Object.entries(filtered)) {
        if (!skip.has(k)) mergedSettings[k] = v;
      }
      if (Object.keys(mergedSettings).length > 0) {
        this.updateSettings(mergedSettings);
      }
    }
    return counts;
  }

  close() {
    this.db.close();
  }
}

/**
 * Fallback atomic JSON-file store for older Node (<22.5) environments without node:sqlite.
 */
class JsonFallbackBackend {
  constructor(jsonPath) {
    this.dbPath = jsonPath;
    this.engine = 'json-fallback';
    this._secretStore = null;
    fs.mkdirSync(path.dirname(jsonPath), { recursive: true });
    this.state = {
      favorites: {},
      watch_history: {},
      watch_activity: {},
      source_states: {},
      danmaku_bindings: {},
      danmaku_series_bindings: {},
      anime_source_bindings: {},
      api_cache: {},
      settings: {},
    };
    if (fs.existsSync(jsonPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
        this.state = { ...this.state, ...parsed };
      } catch {
        // start clean if corrupted
      }
    }
  }

  persist() {
    const tmp = `${this.dbPath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), 'utf8');
    fs.renameSync(tmp, this.dbPath);
  }

  listFavorites(status = null) {
    let arr = Object.values(this.state.favorites);
    if (status && status !== 'all') arr = arr.filter((x) => x.status === status);
    return arr.sort((a, b) => b.updated_at - a.updated_at);
  }

  getFavorite(animeId) {
    return this.state.favorites[String(animeId)] || null;
  }

  upsertFavorite(item) {
    const id = String(item.anime_id);
    const now = item._preserveUpdatedAt && Number(item.updated_at) > 0 ? Number(item.updated_at) : Date.now();
    const prev = this.state.favorites[id];
    this.state.favorites[id] = {
      anime_id: id,
      title: String(item.title || ''),
      title_cn: String(item.title_cn || ''),
      cover: String(item.cover || ''),
      score: Number(item.score || 0),
      total_eps: Number(item.total_eps || 0),
      air_date: String(item.air_date || ''),
      status: String(item.status || 'watching'),
      added_at: prev ? prev.added_at : item._preserveUpdatedAt && Number(item.added_at) > 0 ? Number(item.added_at) : now,
      updated_at: now,
    };
    this.persist();
    return this.state.favorites[id];
  }

  deleteFavorite(animeId) {
    const id = String(animeId);
    if (!this.state.favorites[id]) return false;
    delete this.state.favorites[id];
    this.persist();
    return true;
  }

  listHistory(limit = 50, latestPerAnime = false) {
    const all = Object.values(this.state.watch_history).sort((a, b) => b.updated_at - a.updated_at);
    if (!latestPerAnime) return all.slice(0, limit);
    const seen = new Set();
    const out = [];
    for (const row of all) {
      if (!seen.has(row.anime_id)) {
        seen.add(row.anime_id);
        out.push(row);
      }
      if (out.length >= limit) break;
    }
    return out;
  }

  getAnimeProgress(animeId) {
    return Object.values(this.state.watch_history)
      .filter((x) => x.anime_id === String(animeId))
      .sort((a, b) => a.episode_number - b.episode_number);
  }

  getEpisodeProgress(animeId, episodeNumber) {
    return this.state.watch_history[`${animeId}::${Number(episodeNumber)}`] || null;
  }

  listAllHistory() {
    return Object.values(this.state.watch_history).sort((a, b) => b.updated_at - a.updated_at);
  }

  listWatchActivity(sinceDateKey = '') {
    if (!this.state.watch_activity) this.state.watch_activity = {};
    let rows = Object.values(this.state.watch_activity);
    if (sinceDateKey) {
      rows = rows.filter((r) => String(r.date_key) >= String(sinceDateKey));
    }
    return rows.sort((a, b) => String(a.date_key).localeCompare(String(b.date_key)) || a.updated_at - b.updated_at);
  }

  upsertWatchActivity(row, { mode = 'add' } = {}) {
    if (!this.state.watch_activity) this.state.watch_activity = {};
    const dateKey = String(row.date_key || toLocalDateKey(row.updated_at || Date.now()));
    const animeId = String(row.anime_id || '');
    const epNum = Number(row.episode_number || 0);
    const sec = Math.max(0, Number(row.watched_sec || 0));
    if (!animeId || !dateKey || sec <= 0) return null;
    const hourBucket = Math.max(0, Math.min(23, Number(row.hour_bucket ?? new Date(row.updated_at || Date.now()).getHours()) || 0));
    const updatedAt = Number(row.updated_at || Date.now());
    const key = `${dateKey}::${animeId}::${epNum}`;
    const prev = this.state.watch_activity[key];
    if (prev) {
      this.state.watch_activity[key] = {
        date_key: dateKey,
        anime_id: animeId,
        episode_number: epNum,
        watched_sec: mode === 'max' ? Math.max(Number(prev.watched_sec || 0), sec) : Number(prev.watched_sec || 0) + sec,
        hour_bucket: mode === 'max' && updatedAt < Number(prev.updated_at || 0) ? prev.hour_bucket : hourBucket,
        updated_at: mode === 'max' ? Math.max(Number(prev.updated_at || 0), updatedAt) : updatedAt,
      };
    } else {
      this.state.watch_activity[key] = {
        date_key: dateKey,
        anime_id: animeId,
        episode_number: epNum,
        watched_sec: sec,
        hour_bucket: hourBucket,
        updated_at: updatedAt,
      };
    }
    this.persist();
    return this.state.watch_activity[key];
  }

  upsertProgress(entry) {
    const key = `${entry.anime_id}::${Number(entry.episode_number)}`;
    const prev = this.state.watch_history[key] || null;
    const now = entry._preserveUpdatedAt && Number(entry.updated_at) > 0 ? Number(entry.updated_at) : Date.now();
    const newPos = Math.max(0, Number(entry.position_sec || 0));
    this.state.watch_history[key] = {
      anime_id: String(entry.anime_id),
      episode_number: Number(entry.episode_number),
      episode_title: String(entry.episode_title || prev?.episode_title || ''),
      anime_title: String(entry.anime_title || prev?.anime_title || ''),
      anime_title_cn: String(entry.anime_title_cn || prev?.anime_title_cn || ''),
      cover: String(entry.cover || prev?.cover || ''),
      source_id: String(entry.source_id || prev?.source_id || ''),
      source_name: String(entry.source_name || prev?.source_name || ''),
      route_name: String(entry.route_name || prev?.route_name || ''),
      stream_url: String(entry.stream_url || prev?.stream_url || ''),
      position_sec: newPos,
      duration_sec: Math.max(0, Number(entry.duration_sec || prev?.duration_sec || 0)),
      updated_at: now,
    };
    if (!entry._skipActivity) {
      let deltaSec = 0;
      if (prev) {
        const diff = newPos - Number(prev.position_sec || 0);
        if (diff > 0 && diff <= 120) deltaSec = diff;
      } else if (newPos > 0) {
        deltaSec = Math.min(newPos, 120);
      }
      if (deltaSec > 0) {
        this.upsertWatchActivity(
          {
            date_key: toLocalDateKey(now),
            anime_id: entry.anime_id,
            episode_number: entry.episode_number,
            watched_sec: deltaSec,
            hour_bucket: new Date(now).getHours(),
            updated_at: now,
          },
          { mode: 'add' }
        );
      }
    }
    this.persist();
    return this.state.watch_history[key];
  }

  deleteHistoryItem(animeId, episodeNumber = null) {
    let deleted = false;
    for (const key of Object.keys(this.state.watch_history)) {
      const row = this.state.watch_history[key];
      if (row.anime_id === String(animeId) && (episodeNumber === null || row.episode_number === Number(episodeNumber))) {
        delete this.state.watch_history[key];
        deleted = true;
      }
    }
    if (deleted) this.persist();
    return deleted;
  }

  clearHistory() {
    this.state.watch_history = {};
    this.persist();
  }

  listSourceStates() {
    return { ...this.state.source_states };
  }

  getSourceState(sourceId) {
    return this.state.source_states[String(sourceId)] || null;
  }

  upsertSourceState(sourceId, patch = {}) {
    const id = String(sourceId);
    const prev = this.state.source_states[id] || {
      source_id: id,
      enabled: true,
      priority: 100,
      health_status: 'unknown',
      latency_ms: null,
      last_checked_at: null,
      last_error: '',
    };
    this.state.source_states[id] = { ...prev, ...patch, source_id: id };
    this.persist();
    return this.state.source_states[id];
  }

  deleteSourceState(sourceId) {
    delete this.state.source_states[String(sourceId)];
    this.persist();
  }

  getDanmakuBinding(animeId, episodeNumber) {
    return this.state.danmaku_bindings[`${animeId}::${Number(episodeNumber)}`] || null;
  }

  upsertDanmakuBinding(binding) {
    const key = `${binding.anime_id}::${Number(binding.episode_number)}`;
    const numericId = Number.isFinite(Number(binding.dandan_episode_id)) ? Number(binding.dandan_episode_id) : 0;
    const epKey = String(
      binding.episode_key ||
        (binding.dandan_episode_id !== undefined && binding.dandan_episode_id !== null
          ? Number.isFinite(Number(binding.dandan_episode_id))
            ? Math.abs(Number(binding.dandan_episode_id))
            : binding.dandan_episode_id
          : '')
    );
    this.state.danmaku_bindings[key] = {
      ...binding,
      dandan_episode_id: numericId,
      episode_key: epKey,
      provider: String(binding.provider || ''),
      updated_at: Date.now(),
    };
    this.persist();
    return this.state.danmaku_bindings[key];
  }

  deleteDanmakuBindingsForAnime(animeId) {
    const prefix = `${animeId}::`;
    for (const k of Object.keys(this.state.danmaku_bindings)) {
      if (k.startsWith(prefix)) delete this.state.danmaku_bindings[k];
    }
    this.persist();
  }

  getDanmakuSeriesBinding(animeId) {
    if (!animeId) return null;
    return this.state.danmaku_series_bindings?.[String(animeId)] || null;
  }

  upsertDanmakuSeriesBinding(binding) {
    if (!this.state.danmaku_series_bindings) this.state.danmaku_series_bindings = {};
    const id = String(binding.anime_id);
    this.state.danmaku_series_bindings[id] = {
      anime_id: id,
      provider: String(binding.provider || 'dandanplay'),
      remote_anime_id: String(binding.remote_anime_id),
      anime_title: String(binding.anime_title || ''),
      episode_offset: Number(binding.episode_offset || 0),
      updated_at: Date.now(),
    };
    this.persist();
    return this.state.danmaku_series_bindings[id];
  }

  deleteDanmakuSeriesBinding(animeId) {
    if (this.state.danmaku_series_bindings) {
      delete this.state.danmaku_series_bindings[String(animeId)];
      this.persist();
    }
  }

  getAnimeSourceBinding(animeId) {
    if (!animeId) return null;
    return this.state.anime_source_bindings?.[String(animeId)] || null;
  }

  upsertAnimeSourceBinding(binding) {
    if (!this.state.anime_source_bindings) this.state.anime_source_bindings = {};
    const id = String(binding.anime_id);
    this.state.anime_source_bindings[id] = {
      anime_id: id,
      source_id: String(binding.source_id),
      source_name: String(binding.source_name || ''),
      candidate_id: String(binding.candidate_id),
      candidate_title: String(binding.candidate_title || ''),
      route_name: String(binding.route_name || ''),
      custom_keyword: String(binding.custom_keyword || ''),
      updated_at: Date.now(),
    };
    this.persist();
    return this.state.anime_source_bindings[id];
  }

  deleteAnimeSourceBinding(animeId) {
    const id = String(animeId);
    if (!this.state.anime_source_bindings?.[id]) return false;
    delete this.state.anime_source_bindings[id];
    this.persist();
    return true;
  }

  getCacheEntry(cacheKey, { allowExpired = false } = {}) {
    const entry = this.state.api_cache[cacheKey];
    if (!entry) return null;
    const expired = entry.expires_at < Date.now();
    if (expired && !allowExpired) {
      delete this.state.api_cache[cacheKey];
      return null;
    }
    return {
      payload: entry.payload,
      expired,
      expiresAt: entry.expires_at,
      updatedAt: entry.updated_at || 0,
    };
  }

  getCache(cacheKey) {
    const entry = this.getCacheEntry(cacheKey, { allowExpired: false });
    return entry ? entry.payload : null;
  }

  setCache(cacheKey, payload, ttlMs) {
    this.state.api_cache[cacheKey] = { payload, expires_at: Date.now() + ttlMs, updated_at: Date.now() };
    this.persist();
  }

  clearCache(prefix = '') {
    if (!prefix) {
      this.state.api_cache = {};
    } else {
      for (const k of Object.keys(this.state.api_cache)) {
        if (k.startsWith(prefix)) delete this.state.api_cache[k];
      }
    }
    this.persist();
  }

  listCacheEntriesByPrefix(prefix = '') {
    const out = [];
    for (const [k, entry] of Object.entries(this.state.api_cache || {})) {
      if (!prefix || k.startsWith(prefix)) {
        out.push({
          cacheKey: k,
          payload: entry?.payload,
          updatedAt: Number(entry?.updated_at || 0),
        });
      }
    }
    return out;
  }

  attachSecretStore(secretStore) {
    this._secretStore = secretStore || null;
  }

  getRawSettings() {
    return { ...DEFAULT_SETTINGS, ...this.state.settings };
  }

  getSettings() {
    const out = this.getRawSettings();
    if (this._secretStore && out.useKeychain) {
      for (const key of SENSITIVE_SETTING_KEYS) {
        try {
          const secVal = this._secretStore.get(key);
          if (secVal !== null && secVal !== undefined && secVal !== '') {
            out[key] = secVal;
          }
        } catch {
          // ignore
        }
      }
    }
    return out;
  }

  updateSettings(patch = {}) {
    const prevRaw = this.getRawSettings();
    const nextUseKeychain =
      patch.useKeychain !== undefined ? Boolean(patch.useKeychain) : Boolean(prevRaw.useKeychain);
    const toPersist = { ...patch };

    if (this._secretStore) {
      if (nextUseKeychain) {
        for (const key of SENSITIVE_SETTING_KEYS) {
          if (key in toPersist) {
            const val = String(toPersist[key] ?? '').trim();
            if (val) this._secretStore.set(key, val);
            else this._secretStore.remove(key);
            toPersist[key] = '';
          } else if (!prevRaw.useKeychain && prevRaw[key]) {
            const existingPlain = String(prevRaw[key]).trim();
            if (existingPlain) {
              this._secretStore.set(key, existingPlain);
              toPersist[key] = '';
            }
          }
        }
      } else if (prevRaw.useKeychain && !nextUseKeychain) {
        for (const key of SENSITIVE_SETTING_KEYS) {
          if (!(key in toPersist)) {
            const existingSec = this._secretStore.get(key);
            if (existingSec) toPersist[key] = existingSec;
          }
          this._secretStore.remove(key);
        }
      }
    }

    this.state.settings = { ...this.state.settings, ...toPersist };
    this.persist();
    return this.getSettings();
  }

  exportAll({ includeSecrets = false } = {}) {
    return {
      exportedAt: new Date().toISOString(),
      version: 3,
      secretsRedacted: !includeSecrets,
      favorites: this.listFavorites(),
      watch_history: this.listAllHistory(),
      watch_activity: this.listWatchActivity(),
      source_states: Object.values(this.state.source_states),
      danmaku_bindings: Object.values(this.state.danmaku_bindings),
      danmaku_series_bindings: Object.values(this.state.danmaku_series_bindings || {}),
      anime_source_bindings: Object.values(this.state.anime_source_bindings || {}),
      settings: redactSettingsForExport(this.getSettings(), includeSecrets),
    };
  }

  importAll(bundle) {
    if (Array.isArray(bundle.favorites)) bundle.favorites.forEach((x) => this.upsertFavorite({ ...x, _preserveUpdatedAt: true }));
    if (Array.isArray(bundle.watch_history)) {
      bundle.watch_history.forEach((x) => this.upsertProgress({ ...x, _skipActivity: true, _preserveUpdatedAt: true }));
    }
    if (Array.isArray(bundle.watch_activity)) {
      bundle.watch_activity.forEach((x) => this.upsertWatchActivity(x, { mode: 'max' }));
    }
    if (Array.isArray(bundle.source_states)) bundle.source_states.forEach((x) => this.upsertSourceState(x.source_id, x));
    if (Array.isArray(bundle.danmaku_bindings)) bundle.danmaku_bindings.forEach((x) => this.upsertDanmakuBinding(x));
    if (Array.isArray(bundle.danmaku_series_bindings)) bundle.danmaku_series_bindings.forEach((x) => this.upsertDanmakuSeriesBinding(x));
    if (Array.isArray(bundle.anime_source_bindings)) bundle.anime_source_bindings.forEach((x) => this.upsertAnimeSourceBinding(x));
    if (bundle.settings) this.updateSettings(filterImportedSettings(bundle.settings));
  }

  mergeAll(
    bundle,
    {
      preserveLocalSettingKeys = [
        'useKeychain',
        'icloudBackupDir',
        'icloudLastBackupAt',
        'icloudLastRestoreAt',
        'iinaPath',
        'mpvPath',
      ],
    } = {}
  ) {
    if (!bundle || typeof bundle !== 'object') {
      throw new Error('Invalid backup bundle');
    }
    const counts = { favorites: 0, watchHistory: 0, watchActivity: 0, bindings: 0 };
    if (Array.isArray(bundle.favorites)) {
      for (const fav of bundle.favorites) {
        if (!fav?.anime_id) continue;
        const local = this.getFavorite(fav.anime_id);
        if (!local || Number(fav.updated_at || 0) > Number(local.updated_at || 0)) {
          this.upsertFavorite({ ...fav, _preserveUpdatedAt: true });
          counts.favorites += 1;
        }
      }
    }
    if (Array.isArray(bundle.watch_history)) {
      for (const item of bundle.watch_history) {
        if (!item?.anime_id || item?.episode_number === undefined) continue;
        const local = this.getEpisodeProgress(item.anime_id, item.episode_number);
        const remTs = Number(item.updated_at || 0);
        const locTs = Number(local?.updated_at || 0);
        if (!local || remTs > locTs || (remTs === locTs && Number(item.position_sec || 0) > Number(local.position_sec || 0))) {
          this.upsertProgress({ ...item, _skipActivity: true, _preserveUpdatedAt: true });
          counts.watchHistory += 1;
        }
      }
    }
    if (Array.isArray(bundle.watch_activity)) {
      for (const act of bundle.watch_activity) {
        if (act?.anime_id && act?.date_key && Number(act.watched_sec || 0) > 0) {
          this.upsertWatchActivity(act, { mode: 'max' });
          counts.watchActivity += 1;
        }
      }
    }
    if (Array.isArray(bundle.source_states)) {
      for (const st of bundle.source_states) {
        if (!st?.source_id) continue;
        const local = this.getSourceState(st.source_id);
        if (!local || Number(st.last_checked_at || 0) > Number(local.last_checked_at || 0)) {
          this.upsertSourceState(st.source_id, st);
        }
      }
    }
    if (Array.isArray(bundle.danmaku_bindings)) {
      for (const b of bundle.danmaku_bindings) {
        if (!b?.anime_id || b?.episode_number === undefined) continue;
        const local = this.getDanmakuBinding(b.anime_id, b.episode_number);
        if (!local || Number(b.updated_at || 0) > Number(local.updated_at || 0)) {
          this.upsertDanmakuBinding(b);
          counts.bindings += 1;
        }
      }
    }
    if (Array.isArray(bundle.danmaku_series_bindings)) {
      for (const sb of bundle.danmaku_series_bindings) {
        if (!sb?.anime_id || !sb?.remote_anime_id) continue;
        const local = this.getDanmakuSeriesBinding(sb.anime_id);
        if (!local || Number(sb.updated_at || 0) > Number(local.updated_at || 0)) {
          this.upsertDanmakuSeriesBinding(sb);
          counts.bindings += 1;
        }
      }
    }
    if (Array.isArray(bundle.anime_source_bindings)) {
      for (const asb of bundle.anime_source_bindings) {
        if (!asb?.anime_id || !asb?.source_id || !asb?.candidate_id) continue;
        const local = this.getAnimeSourceBinding(asb.anime_id);
        if (!local || Number(asb.updated_at || 0) > Number(local.updated_at || 0)) {
          this.upsertAnimeSourceBinding(asb);
          counts.bindings += 1;
        }
      }
    }
    if (bundle.settings && typeof bundle.settings === 'object') {
      const skip = new Set(preserveLocalSettingKeys);
      const filtered = filterImportedSettings(bundle.settings);
      const mergedSettings = {};
      for (const [k, v] of Object.entries(filtered)) {
        if (!skip.has(k)) mergedSettings[k] = v;
      }
      if (Object.keys(mergedSettings).length > 0) {
        this.updateSettings(mergedSettings);
      }
    }
    return counts;
  }

  close() {}
}

export function createJsonFallbackStore(jsonPath) {
  return new JsonFallbackBackend(jsonPath);
}

export function createStore(config) {
  if (sqliteModule && sqliteModule.DatabaseSync) {
    return new SqliteBackend(config.dbPath);
  }
  return new JsonFallbackBackend(config.jsonFallbackPath);
}
