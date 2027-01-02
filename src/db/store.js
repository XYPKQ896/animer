import fs from 'node:fs';
import path from 'node:path';
import { normalizeSubjectMetaRecord } from '../utils/subjectMeta.js';
import { JsonFallbackBackend } from './jsonFallbackBackend.js';
import {
  DEFAULT_SETTINGS,
  PRESERVE_LOCAL_SETTING_KEYS,
  SENSITIVE_SETTING_KEYS,
  filterImportedSettings,
  redactSettingsForExport,
  safeParseStringArray,
  toLocalDateKey,
} from './storeShared.js';

export { DEFAULT_SETTINGS, SENSITIVE_SETTING_KEYS, toLocalDateKey };

let sqliteModule = null;
try {
  // Node 22.5+ ships built-in node:sqlite (zero native compilation needed on Apple Silicon!)
  sqliteModule = await import('node:sqlite');
} catch {
  sqliteModule = null;
}

function hydrateSubjectMetaRow(row) {
  if (!row) return null;
  return {
    anime_id: String(row.anime_id),
    title: String(row.title || ''),
    title_cn: String(row.title_cn || ''),
    cover: String(row.cover || ''),
    score: Number(row.score || 0),
    total_eps: Number(row.total_eps || 0),
    air_date: String(row.air_date || ''),
    tags: safeParseStringArray(row.tags_json),
    studios: safeParseStringArray(row.studios_json),
    updated_at: Number(row.updated_at || 0),
  };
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

      CREATE TABLE IF NOT EXISTS subject_meta (
        anime_id TEXT PRIMARY KEY,
        title TEXT DEFAULT '',
        title_cn TEXT DEFAULT '',
        cover TEXT DEFAULT '',
        score REAL DEFAULT 0,
        total_eps INTEGER DEFAULT 0,
        air_date TEXT DEFAULT '',
        tags_json TEXT NOT NULL DEFAULT '[]',
        studios_json TEXT NOT NULL DEFAULT '[]',
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS source_states (
        source_id TEXT PRIMARY KEY,
        enabled INTEGER NOT NULL DEFAULT 1,
        priority INTEGER NOT NULL DEFAULT 100,
        health_status TEXT NOT NULL DEFAULT 'unknown',
        latency_ms INTEGER,
        last_checked_at INTEGER,
        last_error TEXT DEFAULT '',
        consecutive_failures INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS anime_skip_markers (
        anime_id TEXT PRIMARY KEY,
        op_start REAL NOT NULL DEFAULT 0,
        op_end REAL NOT NULL DEFAULT 0,
        ed_start REAL NOT NULL DEFAULT 0,
        ed_duration REAL NOT NULL DEFAULT 0,
        auto_skip_op INTEGER NOT NULL DEFAULT 0,
        auto_skip_ed INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS offline_episodes (
        cache_id TEXT PRIMARY KEY,
        anime_id TEXT NOT NULL,
        episode_number REAL NOT NULL,
        anime_title TEXT DEFAULT '',
        episode_title TEXT DEFAULT '',
        cover TEXT DEFAULT '',
        source_name TEXT DEFAULT '',
        stream_type TEXT NOT NULL DEFAULT 'mp4',
        status TEXT NOT NULL DEFAULT 'downloading',
        total_bytes INTEGER NOT NULL DEFAULT 0,
        downloaded_bytes INTEGER NOT NULL DEFAULT 0,
        total_segments INTEGER NOT NULL DEFAULT 0,
        downloaded_segments INTEGER NOT NULL DEFAULT 0,
        danmaku_count INTEGER NOT NULL DEFAULT 0,
        entry_file TEXT DEFAULT '',
        error_message TEXT DEFAULT '',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE UNIQUE INDEX IF NOT EXISTS idx_offline_anime_ep
        ON offline_episodes (anime_id, episode_number);

      CREATE TABLE IF NOT EXISTS anime_episode_watch (
        anime_id TEXT PRIMARY KEY,
        anime_title TEXT NOT NULL DEFAULT '',
        cover TEXT DEFAULT '',
        source_id TEXT DEFAULT '',
        source_name TEXT DEFAULT '',
        route_name TEXT DEFAULT '',
        latest_episode REAL NOT NULL DEFAULT 0,
        latest_episode_title TEXT DEFAULT '',
        last_notified_episode REAL NOT NULL DEFAULT 0,
        unseen_count INTEGER NOT NULL DEFAULT 0,
        last_checked_at INTEGER NOT NULL DEFAULT 0,
        last_notified_at INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL DEFAULT 0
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

      CREATE INDEX IF NOT EXISTS idx_api_cache_expires
        ON api_cache (expires_at);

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
    try {
      this.db.exec('ALTER TABLE source_states ADD COLUMN consecutive_failures INTEGER NOT NULL DEFAULT 0;');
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

  // ---- Persistent Subject Metadata (Tags & Studios) ----
  getSubjectMeta(animeId) {
    const row = this.db.prepare('SELECT * FROM subject_meta WHERE anime_id = ?').get(String(animeId));
    return hydrateSubjectMetaRow(row);
  }

  listSubjectMeta() {
    const rows = this.db.prepare('SELECT * FROM subject_meta ORDER BY updated_at DESC').all();
    return rows.map(hydrateSubjectMetaRow);
  }

  upsertSubjectMeta(meta) {
    const norm = normalizeSubjectMetaRecord(meta);
    if (!norm.anime_id) return null;
    const prev = this.getSubjectMeta(norm.anime_id);
    const now = meta?._preserveUpdatedAt && Number(meta.updated_at) > 0 ? Number(meta.updated_at) : Date.now();
    const tags = norm.tags.length > 0 || meta?._overwriteEmpty ? norm.tags : prev?.tags || [];
    const studios = norm.studios.length > 0 || meta?._overwriteEmpty ? norm.studios : prev?.studios || [];

    this.db
      .prepare(`
        INSERT INTO subject_meta (anime_id, title, title_cn, cover, score, total_eps, air_date, tags_json, studios_json, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(anime_id) DO UPDATE SET
          title = CASE WHEN excluded.title != '' THEN excluded.title ELSE subject_meta.title END,
          title_cn = CASE WHEN excluded.title_cn != '' THEN excluded.title_cn ELSE subject_meta.title_cn END,
          cover = CASE WHEN excluded.cover != '' THEN excluded.cover ELSE subject_meta.cover END,
          score = CASE WHEN excluded.score > 0 THEN excluded.score ELSE subject_meta.score END,
          total_eps = CASE WHEN excluded.total_eps > 0 THEN excluded.total_eps ELSE subject_meta.total_eps END,
          air_date = CASE WHEN excluded.air_date != '' THEN excluded.air_date ELSE subject_meta.air_date END,
          tags_json = excluded.tags_json,
          studios_json = excluded.studios_json,
          updated_at = excluded.updated_at
      `)
      .run(
        norm.anime_id,
        norm.title || prev?.title || '',
        norm.title_cn || prev?.title_cn || '',
        norm.cover || prev?.cover || '',
        norm.score > 0 ? norm.score : Number(prev?.score || 0),
        norm.total_eps > 0 ? norm.total_eps : Number(prev?.total_eps || 0),
        norm.air_date || prev?.air_date || '',
        JSON.stringify(tags),
        JSON.stringify(studios),
        now
      );
    return this.getSubjectMeta(norm.anime_id);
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
    /** @type {Record<string, import('../types/animer.d.ts').SourceStateRecord>} */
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
      consecutive_failures: 0,
    };
    const merged = {
      source_id: String(sourceId),
      enabled: patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : existing.enabled ? 1 : 0,
      priority: patch.priority !== undefined ? Number(patch.priority) : existing.priority,
      health_status: patch.health_status !== undefined ? String(patch.health_status) : existing.health_status,
      latency_ms: patch.latency_ms !== undefined ? patch.latency_ms : existing.latency_ms,
      last_checked_at: patch.last_checked_at !== undefined ? patch.last_checked_at : existing.last_checked_at,
      last_error: patch.last_error !== undefined ? String(patch.last_error || '') : existing.last_error,
      consecutive_failures:
        patch.consecutive_failures !== undefined
          ? Math.max(0, Number(patch.consecutive_failures) || 0)
          : Math.max(0, Number(existing.consecutive_failures || 0)),
    };
    this.db
      .prepare(`
        INSERT INTO source_states (source_id, enabled, priority, health_status, latency_ms, last_checked_at, last_error, consecutive_failures)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(source_id) DO UPDATE SET
          enabled = excluded.enabled,
          priority = excluded.priority,
          health_status = excluded.health_status,
          latency_ms = excluded.latency_ms,
          last_checked_at = excluded.last_checked_at,
          last_error = excluded.last_error,
          consecutive_failures = excluded.consecutive_failures
      `)
      .run(
        merged.source_id,
        merged.enabled,
        merged.priority,
        merged.health_status,
        merged.latency_ms,
        merged.last_checked_at,
        merged.last_error,
        merged.consecutive_failures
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

  // ---- Per-Anime OP / ED Skip Markers ----
  getAnimeSkipMarkers(animeId) {
    if (!animeId) return null;
    const row = this.db.prepare('SELECT * FROM anime_skip_markers WHERE anime_id = ?').get(String(animeId));
    if (!row) return null;
    return {
      anime_id: String(row.anime_id),
      op_start: Math.max(0, Number(row.op_start || 0)),
      op_end: Math.max(0, Number(row.op_end || 0)),
      ed_start: Math.max(0, Number(row.ed_start || 0)),
      ed_duration: Math.max(0, Number(row.ed_duration || 0)),
      auto_skip_op: Boolean(row.auto_skip_op),
      auto_skip_ed: Boolean(row.auto_skip_ed),
      updated_at: Number(row.updated_at || 0),
    };
  }

  listAnimeSkipMarkers() {
    const rows = this.db.prepare('SELECT * FROM anime_skip_markers ORDER BY updated_at DESC').all();
    return rows.map((row) => ({
      anime_id: String(row.anime_id),
      op_start: Math.max(0, Number(row.op_start || 0)),
      op_end: Math.max(0, Number(row.op_end || 0)),
      ed_start: Math.max(0, Number(row.ed_start || 0)),
      ed_duration: Math.max(0, Number(row.ed_duration || 0)),
      auto_skip_op: Boolean(row.auto_skip_op),
      auto_skip_ed: Boolean(row.auto_skip_ed),
      updated_at: Number(row.updated_at || 0),
    }));
  }

  upsertAnimeSkipMarkers(marker) {
    const animeId = String(marker?.anime_id || '').trim();
    if (!animeId) return null;
    const clampSec = (v) => {
      const n = Number(v);
      return Number.isFinite(n) && n > 0 ? Number(Math.min(7200, n).toFixed(2)) : 0;
    };
    const opStart = clampSec(marker.op_start);
    const opEnd = clampSec(marker.op_end);
    const edStart = clampSec(marker.ed_start);
    const edDuration = clampSec(marker.ed_duration);
    const autoSkipOp = marker.auto_skip_op ? 1 : 0;
    const autoSkipEd = marker.auto_skip_ed ? 1 : 0;
    const now = marker._preserveUpdatedAt && Number(marker.updated_at) > 0 ? Number(marker.updated_at) : Date.now();

    this.db
      .prepare(`
        INSERT INTO anime_skip_markers (anime_id, op_start, op_end, ed_start, ed_duration, auto_skip_op, auto_skip_ed, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(anime_id) DO UPDATE SET
          op_start = excluded.op_start,
          op_end = excluded.op_end,
          ed_start = excluded.ed_start,
          ed_duration = excluded.ed_duration,
          auto_skip_op = excluded.auto_skip_op,
          auto_skip_ed = excluded.auto_skip_ed,
          updated_at = excluded.updated_at
      `)
      .run(animeId, opStart, opEnd, edStart, edDuration, autoSkipOp, autoSkipEd, now);
    return this.getAnimeSkipMarkers(animeId);
  }

  deleteAnimeSkipMarkers(animeId) {
    const res = this.db.prepare('DELETE FROM anime_skip_markers WHERE anime_id = ?').run(String(animeId));
    return res.changes > 0;
  }

  // ---- Offline Cached Episodes ----
  listOfflineEpisodes(animeId = '') {
    if (animeId) {
      return this.db
        .prepare('SELECT * FROM offline_episodes WHERE anime_id = ? ORDER BY episode_number ASC')
        .all(String(animeId));
    }
    return this.db.prepare('SELECT * FROM offline_episodes ORDER BY updated_at DESC').all();
  }

  getOfflineEpisode(cacheId) {
    if (!cacheId) return null;
    return this.db.prepare('SELECT * FROM offline_episodes WHERE cache_id = ?').get(String(cacheId)) || null;
  }

  getOfflineEpisodeByAnimeEp(animeId, episodeNumber) {
    if (!animeId) return null;
    return (
      this.db
        .prepare('SELECT * FROM offline_episodes WHERE anime_id = ? AND episode_number = ?')
        .get(String(animeId), Number(episodeNumber)) || null
    );
  }

  upsertOfflineEpisode(row) {
    const cacheId = String(row?.cache_id || '').trim();
    if (!cacheId) return null;
    const prev = this.getOfflineEpisode(cacheId);
    const now = Date.now();
    const createdAt = prev ? Number(prev.created_at || now) : Number(row.created_at || now);
    const merged = {
      cache_id: cacheId,
      anime_id: String(row.anime_id ?? prev?.anime_id ?? ''),
      episode_number: Number(row.episode_number ?? prev?.episode_number ?? 1),
      anime_title: String(row.anime_title ?? prev?.anime_title ?? ''),
      episode_title: String(row.episode_title ?? prev?.episode_title ?? ''),
      cover: String(row.cover ?? prev?.cover ?? ''),
      source_name: String(row.source_name ?? prev?.source_name ?? ''),
      stream_type: String(row.stream_type ?? prev?.stream_type ?? 'mp4'),
      status: String(row.status ?? prev?.status ?? 'downloading'),
      total_bytes: Math.max(0, Number(row.total_bytes ?? prev?.total_bytes ?? 0) || 0),
      downloaded_bytes: Math.max(0, Number(row.downloaded_bytes ?? prev?.downloaded_bytes ?? 0) || 0),
      total_segments: Math.max(0, Number(row.total_segments ?? prev?.total_segments ?? 0) || 0),
      downloaded_segments: Math.max(0, Number(row.downloaded_segments ?? prev?.downloaded_segments ?? 0) || 0),
      danmaku_count: Math.max(0, Number(row.danmaku_count ?? prev?.danmaku_count ?? 0) || 0),
      entry_file: String(row.entry_file ?? prev?.entry_file ?? ''),
      error_message: String(row.error_message ?? prev?.error_message ?? ''),
      created_at: createdAt,
      updated_at: now,
    };
    this.db
      .prepare(`
        INSERT INTO offline_episodes (
          cache_id, anime_id, episode_number, anime_title, episode_title, cover, source_name,
          stream_type, status, total_bytes, downloaded_bytes, total_segments, downloaded_segments,
          danmaku_count, entry_file, error_message, created_at, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(cache_id) DO UPDATE SET
          anime_title = excluded.anime_title,
          episode_title = excluded.episode_title,
          cover = excluded.cover,
          source_name = excluded.source_name,
          stream_type = excluded.stream_type,
          status = excluded.status,
          total_bytes = excluded.total_bytes,
          downloaded_bytes = excluded.downloaded_bytes,
          total_segments = excluded.total_segments,
          downloaded_segments = excluded.downloaded_segments,
          danmaku_count = excluded.danmaku_count,
          entry_file = excluded.entry_file,
          error_message = excluded.error_message,
          updated_at = excluded.updated_at
      `)
      .run(
        merged.cache_id,
        merged.anime_id,
        merged.episode_number,
        merged.anime_title,
        merged.episode_title,
        merged.cover,
        merged.source_name,
        merged.stream_type,
        merged.status,
        merged.total_bytes,
        merged.downloaded_bytes,
        merged.total_segments,
        merged.downloaded_segments,
        merged.danmaku_count,
        merged.entry_file,
        merged.error_message,
        merged.created_at,
        merged.updated_at
      );
    return this.getOfflineEpisode(cacheId);
  }

  deleteOfflineEpisode(cacheId) {
    const res = this.db.prepare('DELETE FROM offline_episodes WHERE cache_id = ?').run(String(cacheId));
    return res.changes > 0;
  }

  // ---- Per-Anime Episode Update Watch State ----
  listEpisodeWatchStates() {
    return this.db
      .prepare('SELECT * FROM anime_episode_watch ORDER BY unseen_count DESC, updated_at DESC')
      .all();
  }

  getEpisodeWatchState(animeId) {
    if (!animeId) return null;
    return this.db.prepare('SELECT * FROM anime_episode_watch WHERE anime_id = ?').get(String(animeId)) || null;
  }

  upsertEpisodeWatchState(row) {
    const animeId = String(row?.anime_id || '').trim();
    if (!animeId) return null;
    const prev = this.getEpisodeWatchState(animeId);
    const now = Date.now();
    const merged = {
      anime_id: animeId,
      anime_title: String(row.anime_title ?? prev?.anime_title ?? ''),
      cover: String(row.cover ?? prev?.cover ?? ''),
      source_id: String(row.source_id ?? prev?.source_id ?? ''),
      source_name: String(row.source_name ?? prev?.source_name ?? ''),
      route_name: String(row.route_name ?? prev?.route_name ?? ''),
      latest_episode: Math.max(0, Number(row.latest_episode ?? prev?.latest_episode ?? 0) || 0),
      latest_episode_title: String(row.latest_episode_title ?? prev?.latest_episode_title ?? ''),
      last_notified_episode: Math.max(0, Number(row.last_notified_episode ?? prev?.last_notified_episode ?? 0) || 0),
      unseen_count: Math.max(0, Math.floor(Number(row.unseen_count ?? prev?.unseen_count ?? 0) || 0)),
      last_checked_at: Math.max(0, Number(row.last_checked_at ?? prev?.last_checked_at ?? 0) || 0),
      last_notified_at: Math.max(0, Number(row.last_notified_at ?? prev?.last_notified_at ?? 0) || 0),
      updated_at: now,
    };
    this.db
      .prepare(`
        INSERT INTO anime_episode_watch (
          anime_id, anime_title, cover, source_id, source_name, route_name,
          latest_episode, latest_episode_title, last_notified_episode,
          unseen_count, last_checked_at, last_notified_at, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(anime_id) DO UPDATE SET
          anime_title = excluded.anime_title,
          cover = excluded.cover,
          source_id = excluded.source_id,
          source_name = excluded.source_name,
          route_name = excluded.route_name,
          latest_episode = excluded.latest_episode,
          latest_episode_title = excluded.latest_episode_title,
          last_notified_episode = excluded.last_notified_episode,
          unseen_count = excluded.unseen_count,
          last_checked_at = excluded.last_checked_at,
          last_notified_at = excluded.last_notified_at,
          updated_at = excluded.updated_at
      `)
      .run(
        merged.anime_id,
        merged.anime_title,
        merged.cover,
        merged.source_id,
        merged.source_name,
        merged.route_name,
        merged.latest_episode,
        merged.latest_episode_title,
        merged.last_notified_episode,
        merged.unseen_count,
        merged.last_checked_at,
        merged.last_notified_at,
        merged.updated_at
      );
    return this.getEpisodeWatchState(animeId);
  }

  markEpisodeWatchSeen(animeId, seenEpisode = null) {
    const existing = this.getEpisodeWatchState(animeId);
    if (!existing) return null;
    const nextNotified = Math.max(
      Number(existing.last_notified_episode || 0),
      Number(existing.latest_episode || 0),
      Number(seenEpisode || 0) || 0
    );
    return this.upsertEpisodeWatchState({
      ...existing,
      last_notified_episode: nextNotified,
      unseen_count: 0,
    });
  }

  deleteEpisodeWatchState(animeId) {
    const res = this.db.prepare('DELETE FROM anime_episode_watch WHERE anime_id = ?').run(String(animeId));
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

  pruneExpiredCache({ graceMs = 24 * 60 * 60 * 1000, maxRows = 1000 } = {}) {
    const cutoff = Date.now() - Math.max(0, Number(graceMs || 0));
    const expRes = this.db.prepare('DELETE FROM api_cache WHERE expires_at < ?').run(cutoff);
    const deletedExpired = Number(expRes.changes || 0);

    let deletedOverflow = 0;
    const limit = Math.max(1, Number(maxRows || 1000));
    const countRow = this.db.prepare('SELECT COUNT(*) AS cnt FROM api_cache').get();
    const total = Number(countRow?.cnt || 0);
    if (total > limit) {
      const excess = total - limit;
      const ovfRes = this.db
        .prepare(`
          DELETE FROM api_cache
          WHERE cache_key IN (
            SELECT cache_key FROM api_cache ORDER BY updated_at ASC LIMIT ?
          )
        `)
        .run(excess);
      deletedOverflow = Number(ovfRes.changes || 0);
    }

    const remRow = this.db.prepare('SELECT COUNT(*) AS cnt FROM api_cache').get();
    return {
      deletedExpired,
      deletedOverflow,
      remaining: Number(remRow?.cnt || 0),
    };
  }

  getCacheStats() {
    const now = Date.now();
    const row = this.db
      .prepare(`
        SELECT
          COUNT(*) AS totalRows,
          SUM(CASE WHEN expires_at < ? THEN 1 ELSE 0 END) AS expiredRows,
          COALESCE(SUM(LENGTH(payload)), 0) AS approxBytes
        FROM api_cache
      `)
      .get(now);
    return {
      totalRows: Number(row?.totalRows || 0),
      expiredRows: Number(row?.expiredRows || 0),
      approxBytes: Number(row?.approxBytes || 0),
    };
  }

  optimize() {
    try {
      this.db.exec('PRAGMA optimize;');
    } catch {
      // ignore if database is closing
    }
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
      subject_meta: this.listSubjectMeta(),
      source_states: this.db.prepare('SELECT * FROM source_states').all(),
      danmaku_bindings: this.db.prepare('SELECT * FROM danmaku_bindings').all(),
      danmaku_series_bindings: this.db.prepare('SELECT * FROM danmaku_series_bindings').all(),
      anime_source_bindings: this.db.prepare('SELECT * FROM anime_source_bindings').all(),
      anime_skip_markers: this.listAnimeSkipMarkers(),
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
    if (Array.isArray(bundle.subject_meta)) {
      for (const sm of bundle.subject_meta) {
        if (sm?.anime_id) {
          this.upsertSubjectMeta({ ...sm, _preserveUpdatedAt: true });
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
    if (Array.isArray(bundle.anime_skip_markers)) {
      for (const m of bundle.anime_skip_markers) {
        if (m?.anime_id) {
          this.upsertAnimeSkipMarkers({ ...m, _preserveUpdatedAt: true });
        }
      }
    }
    if (bundle.settings && typeof bundle.settings === 'object') {
      this.updateSettings(filterImportedSettings(bundle.settings));
    }
  }

  mergeAll(bundle, { preserveLocalSettingKeys = PRESERVE_LOCAL_SETTING_KEYS } = {}) {
    if (!bundle || typeof bundle !== 'object') {
      throw new Error('Invalid backup bundle');
    }
    const counts = { favorites: 0, watchHistory: 0, watchActivity: 0, subjectMeta: 0, skipMarkers: 0, bindings: 0 };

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
    if (Array.isArray(bundle.subject_meta)) {
      for (const sm of bundle.subject_meta) {
        if (!sm?.anime_id) continue;
        const local = this.getSubjectMeta(sm.anime_id);
        const remTs = Number(sm.updated_at || 0);
        const locTs = Number(local?.updated_at || 0);
        const needsBackfill =
          local &&
          ((local.tags.length === 0 && Array.isArray(sm.tags) && sm.tags.length > 0) ||
            (local.studios.length === 0 && Array.isArray(sm.studios) && sm.studios.length > 0));
        if (!local || remTs > locTs || needsBackfill) {
          this.upsertSubjectMeta({ ...sm, _preserveUpdatedAt: true });
          counts.subjectMeta += 1;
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
    if (Array.isArray(bundle.anime_skip_markers)) {
      for (const m of bundle.anime_skip_markers) {
        if (!m?.anime_id) continue;
        const local = this.getAnimeSkipMarkers(m.anime_id);
        if (!local || Number(m.updated_at || 0) > Number(local.updated_at || 0)) {
          this.upsertAnimeSkipMarkers({ ...m, _preserveUpdatedAt: true });
          counts.skipMarkers += 1;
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
    this.optimize();
    this.db.close();
  }
}

export function createJsonFallbackStore(jsonPath) {
  return new JsonFallbackBackend(jsonPath);
}

/**
 * Creates the SQLite (or JSON fallback) persistence store.
 *
 * @param {{ dbPath?: string, jsonFallbackPath?: string }} config
 * @returns {import('../types/animer.d.ts').AnimerStore}
 */
export function createStore(config) {
  if (sqliteModule && sqliteModule.DatabaseSync) {
    return new SqliteBackend(config.dbPath);
  }
  return new JsonFallbackBackend(config.jsonFallbackPath);
}
