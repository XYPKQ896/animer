import fs from 'node:fs';
import path from 'node:path';
import { normalizeSubjectMetaRecord } from '../utils/subjectMeta.js';
import {
  DEFAULT_SETTINGS,
  PRESERVE_LOCAL_SETTING_KEYS,
  SENSITIVE_SETTING_KEYS,
  filterImportedSettings,
  redactSettingsForExport,
  safeParseStringArray,
  toLocalDateKey,
} from './storeShared.js';

/**
 * Fallback atomic JSON-file store for older Node (<22.5) environments without node:sqlite.
 */
export class JsonFallbackBackend {
  constructor(jsonPath) {
    this.dbPath = jsonPath;
    this.engine = 'json-fallback';
    this._secretStore = null;
    fs.mkdirSync(path.dirname(jsonPath), { recursive: true });
    this.state = {
      favorites: {},
      watch_history: {},
      watch_activity: {},
      subject_meta: {},
      source_states: {},
      danmaku_bindings: {},
      danmaku_series_bindings: {},
      anime_source_bindings: {},
      anime_skip_markers: {},
      offline_episodes: {},
      anime_episode_watch: {},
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

  // ---- Persistent Subject Metadata (Tags & Studios) ----
  getSubjectMeta(animeId) {
    if (!this.state.subject_meta) this.state.subject_meta = {};
    const row = this.state.subject_meta[String(animeId)];
    if (!row) return null;
    return {
      ...row,
      tags: safeParseStringArray(row.tags),
      studios: safeParseStringArray(row.studios),
    };
  }

  listSubjectMeta() {
    if (!this.state.subject_meta) this.state.subject_meta = {};
    return Object.values(this.state.subject_meta)
      .map((row) => ({
        ...row,
        tags: safeParseStringArray(row.tags),
        studios: safeParseStringArray(row.studios),
      }))
      .sort((a, b) => Number(b.updated_at || 0) - Number(a.updated_at || 0));
  }

  upsertSubjectMeta(meta) {
    if (!this.state.subject_meta) this.state.subject_meta = {};
    const norm = normalizeSubjectMetaRecord(meta);
    if (!norm.anime_id) return null;
    const prev = this.getSubjectMeta(norm.anime_id);
    const now = meta?._preserveUpdatedAt && Number(meta.updated_at) > 0 ? Number(meta.updated_at) : Date.now();
    const merged = {
      anime_id: norm.anime_id,
      title: norm.title || prev?.title || '',
      title_cn: norm.title_cn || prev?.title_cn || '',
      cover: norm.cover || prev?.cover || '',
      score: norm.score > 0 ? norm.score : Number(prev?.score || 0),
      total_eps: norm.total_eps > 0 ? norm.total_eps : Number(prev?.total_eps || 0),
      air_date: norm.air_date || prev?.air_date || '',
      tags: norm.tags.length > 0 || meta?._overwriteEmpty ? norm.tags : prev?.tags || [],
      studios: norm.studios.length > 0 || meta?._overwriteEmpty ? norm.studios : prev?.studios || [],
      updated_at: now,
    };
    this.state.subject_meta[norm.anime_id] = merged;
    this.persist();
    return this.getSubjectMeta(norm.anime_id);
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
      consecutive_failures: 0,
    };
    this.state.source_states[id] = {
      ...prev,
      ...patch,
      source_id: id,
      consecutive_failures:
        patch.consecutive_failures !== undefined
          ? Math.max(0, Number(patch.consecutive_failures) || 0)
          : Math.max(0, Number(prev.consecutive_failures || 0)),
    };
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

  // ---- Per-Anime OP / ED Skip Markers ----
  getAnimeSkipMarkers(animeId) {
    if (!animeId) return null;
    if (!this.state.anime_skip_markers) this.state.anime_skip_markers = {};
    const row = this.state.anime_skip_markers[String(animeId)];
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
    if (!this.state.anime_skip_markers) this.state.anime_skip_markers = {};
    return Object.values(this.state.anime_skip_markers)
      .map((row) => this.getAnimeSkipMarkers(row.anime_id))
      .filter(Boolean)
      .sort((a, b) => b.updated_at - a.updated_at);
  }

  upsertAnimeSkipMarkers(marker) {
    const animeId = String(marker?.anime_id || '').trim();
    if (!animeId) return null;
    if (!this.state.anime_skip_markers) this.state.anime_skip_markers = {};
    const clampSec = (v) => {
      const n = Number(v);
      return Number.isFinite(n) && n > 0 ? Number(Math.min(7200, n).toFixed(2)) : 0;
    };
    const now = marker._preserveUpdatedAt && Number(marker.updated_at) > 0 ? Number(marker.updated_at) : Date.now();
    this.state.anime_skip_markers[animeId] = {
      anime_id: animeId,
      op_start: clampSec(marker.op_start),
      op_end: clampSec(marker.op_end),
      ed_start: clampSec(marker.ed_start),
      ed_duration: clampSec(marker.ed_duration),
      auto_skip_op: Boolean(marker.auto_skip_op),
      auto_skip_ed: Boolean(marker.auto_skip_ed),
      updated_at: now,
    };
    this.persist();
    return this.getAnimeSkipMarkers(animeId);
  }

  deleteAnimeSkipMarkers(animeId) {
    const id = String(animeId);
    if (!this.state.anime_skip_markers?.[id]) return false;
    delete this.state.anime_skip_markers[id];
    this.persist();
    return true;
  }

  // ---- Offline Cached Episodes ----
  listOfflineEpisodes(animeId = '') {
    if (!this.state.offline_episodes) this.state.offline_episodes = {};
    let arr = Object.values(this.state.offline_episodes);
    if (animeId) {
      arr = arr.filter((x) => x.anime_id === String(animeId));
      return arr.sort((a, b) => Number(a.episode_number) - Number(b.episode_number));
    }
    return arr.sort((a, b) => Number(b.updated_at || 0) - Number(a.updated_at || 0));
  }

  getOfflineEpisode(cacheId) {
    if (!cacheId || !this.state.offline_episodes) return null;
    return this.state.offline_episodes[String(cacheId)] || null;
  }

  getOfflineEpisodeByAnimeEp(animeId, episodeNumber) {
    if (!animeId || !this.state.offline_episodes) return null;
    return (
      Object.values(this.state.offline_episodes).find(
        (x) => x.anime_id === String(animeId) && Number(x.episode_number) === Number(episodeNumber)
      ) || null
    );
  }

  upsertOfflineEpisode(row) {
    const cacheId = String(row?.cache_id || '').trim();
    if (!cacheId) return null;
    if (!this.state.offline_episodes) this.state.offline_episodes = {};
    const prev = this.state.offline_episodes[cacheId] || null;
    const now = Date.now();
    this.state.offline_episodes[cacheId] = {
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
      created_at: prev ? Number(prev.created_at || now) : Number(row.created_at || now),
      updated_at: now,
    };
    this.persist();
    return this.state.offline_episodes[cacheId];
  }

  deleteOfflineEpisode(cacheId) {
    const id = String(cacheId);
    if (!this.state.offline_episodes?.[id]) return false;
    delete this.state.offline_episodes[id];
    this.persist();
    return true;
  }

  listEpisodeWatchStates() {
    return Object.values(this.state.anime_episode_watch || {}).sort(
      (a, b) => Number(b.unseen_count || 0) - Number(a.unseen_count || 0) || Number(b.updated_at || 0) - Number(a.updated_at || 0)
    );
  }

  getEpisodeWatchState(animeId) {
    if (!animeId) return null;
    return this.state.anime_episode_watch?.[String(animeId)] || null;
  }

  upsertEpisodeWatchState(row) {
    const animeId = String(row?.anime_id || '').trim();
    if (!animeId) return null;
    if (!this.state.anime_episode_watch) this.state.anime_episode_watch = {};
    const prev = this.state.anime_episode_watch[animeId];
    const now = Date.now();
    this.state.anime_episode_watch[animeId] = {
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
    this.persist();
    return this.state.anime_episode_watch[animeId];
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
    const id = String(animeId);
    if (!this.state.anime_episode_watch?.[id]) return false;
    delete this.state.anime_episode_watch[id];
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

  pruneExpiredCache({ graceMs = 24 * 60 * 60 * 1000, maxRows = 1000 } = {}) {
    const cutoff = Date.now() - Math.max(0, Number(graceMs || 0));
    let deletedExpired = 0;
    let deletedOverflow = 0;
    const cache = this.state.api_cache || {};

    for (const [k, entry] of Object.entries(cache)) {
      if (!entry || Number(entry.expires_at || 0) < cutoff) {
        delete cache[k];
        deletedExpired += 1;
      }
    }

    const keys = Object.keys(cache);
    const limit = Math.max(1, Number(maxRows || 1000));
    if (keys.length > limit) {
      const sorted = keys
        .map((k) => ({ k, updatedAt: Number(cache[k]?.updated_at || 0) }))
        .sort((a, b) => a.updatedAt - b.updatedAt);
      const excess = sorted.length - limit;
      for (let i = 0; i < excess; i++) {
        delete cache[sorted[i].k];
        deletedOverflow += 1;
      }
    }

    if (deletedExpired > 0 || deletedOverflow > 0) {
      this.persist();
    }
    return {
      deletedExpired,
      deletedOverflow,
      remaining: Object.keys(cache).length,
    };
  }

  getCacheStats() {
    const cache = this.state.api_cache || {};
    const now = Date.now();
    let totalRows = 0;
    let expiredRows = 0;
    let approxBytes = 0;
    for (const entry of Object.values(cache)) {
      totalRows += 1;
      if (Number(entry?.expires_at || 0) < now) expiredRows += 1;
      try {
        approxBytes += Buffer.byteLength(JSON.stringify(entry?.payload ?? ''), 'utf8');
      } catch {
        // ignore
      }
    }
    return { totalRows, expiredRows, approxBytes };
  }

  optimize() {}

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
      subject_meta: this.listSubjectMeta(),
      source_states: Object.values(this.state.source_states),
      danmaku_bindings: Object.values(this.state.danmaku_bindings),
      danmaku_series_bindings: Object.values(this.state.danmaku_series_bindings || {}),
      anime_source_bindings: Object.values(this.state.anime_source_bindings || {}),
      anime_skip_markers: this.listAnimeSkipMarkers(),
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
    if (Array.isArray(bundle.subject_meta)) {
      bundle.subject_meta.forEach((x) => {
        if (x?.anime_id) this.upsertSubjectMeta({ ...x, _preserveUpdatedAt: true });
      });
    }
    if (Array.isArray(bundle.source_states)) bundle.source_states.forEach((x) => this.upsertSourceState(x.source_id, x));
    if (Array.isArray(bundle.danmaku_bindings)) bundle.danmaku_bindings.forEach((x) => this.upsertDanmakuBinding(x));
    if (Array.isArray(bundle.danmaku_series_bindings)) bundle.danmaku_series_bindings.forEach((x) => this.upsertDanmakuSeriesBinding(x));
    if (Array.isArray(bundle.anime_source_bindings)) bundle.anime_source_bindings.forEach((x) => this.upsertAnimeSourceBinding(x));
    if (Array.isArray(bundle.anime_skip_markers)) {
      bundle.anime_skip_markers.forEach((x) => {
        if (x?.anime_id) this.upsertAnimeSkipMarkers({ ...x, _preserveUpdatedAt: true });
      });
    }
    if (bundle.settings) this.updateSettings(filterImportedSettings(bundle.settings));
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

  close() {}
}
