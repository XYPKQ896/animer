import crypto from 'node:crypto';
import { DEFAULT_USER_AGENT, fetchWithTimeout } from '../utils/http.js';
import { upgradeBangumiCoverUrl } from './bangumi.js';

/**
 * Bangumi v0 collection type <-> Animer local favorite status mapping:
 * Bangumi: 1=wish(想看), 2=collect(看过), 3=do(在看), 4=on_hold(搁置), 5=dropped(抛弃)
 * Animer:  'plan' | 'completed' | 'watching' | 'dropped'
 */
export function bgmTypeToLocalStatus(type) {
  const n = Number(type);
  if (n === 1) return 'plan';
  if (n === 2) return 'completed';
  if (n === 3) return 'watching';
  if (n === 4 || n === 5) return 'dropped';
  return 'watching';
}

export function localStatusToBgmType(status) {
  const s = String(status || '').toLowerCase();
  if (s === 'plan') return 1;
  if (s === 'completed') return 2;
  if (s === 'watching') return 3;
  if (s === 'dropped') return 4;
  return 3;
}

export function mapBgmCollectionToLocalFavorite(entry) {
  if (!entry || !entry.subject_id) return null;
  const sub = entry.subject || {};
  const rawCover = upgradeBangumiCoverUrl(
    sub.images?.large || sub.images?.common || sub.images?.medium || sub.images?.small || ''
  );
  const cover = rawCover ? `/api/proxy/image?url=${encodeURIComponent(rawCover)}` : '';
  return {
    anime_id: String(entry.subject_id),
    title: String(sub.name || sub.name_cn || `番剧 #${entry.subject_id}`),
    title_cn: String(sub.name_cn || sub.name || ''),
    cover,
    score: Number(sub.score || sub.rating?.score || 0),
    total_eps: Number(sub.eps || sub.total_episodes || 0),
    air_date: String(sub.date || sub.air_date || ''),
    status: bgmTypeToLocalStatus(entry.type),
  };
}

export function createBangumiSyncService(config, store, logger = null) {
  const baseUrl = String(config.bangumiBaseUrl || 'https://api.bgm.tv').replace(/\/$/, '');
  const userAgent = config.bangumiUserAgent || DEFAULT_USER_AGENT;

  let cachedMe = null; // { tokenHash, expiresAt, result }
  const autoPushedEpisodes = new Set(); // `${animeId}:${epNum}` dedupe per session

  function getToken() {
    const settings = store.getSettings();
    return String(settings.bangumiToken || config.envBangumiToken || '').trim();
  }

  function tokenHash(token) {
    return crypto.createHash('sha256').update(token, 'utf8').digest('hex').slice(0, 16);
  }

  function buildHeaders(token, withJson = false) {
    const headers = {
      'User-Agent': userAgent,
      Accept: 'application/json',
      Authorization: `Bearer ${token}`,
    };
    if (withJson) {
      headers['Content-Type'] = 'application/json';
    }
    return headers;
  }

  async function getAuthStatus({ forceRefresh = false } = {}) {
    const settings = store.getSettings();
    const token = getToken();
    const lastSyncAt = Number(settings.bangumiLastSyncAt || 0);
    if (!token) {
      cachedMe = null;
      return {
        configured: false,
        connected: false,
        user: null,
        lastSyncAt,
        autoSync: Boolean(settings.bangumiAutoSync),
        syncEpisodes: settings.bangumiSyncEpisodes !== false,
      };
    }

    const hash = tokenHash(token);
    if (!forceRefresh && cachedMe && cachedMe.tokenHash === hash && cachedMe.expiresAt > Date.now()) {
      return {
        ...cachedMe.result,
        lastSyncAt,
        autoSync: Boolean(settings.bangumiAutoSync),
        syncEpisodes: settings.bangumiSyncEpisodes !== false,
      };
    }

    try {
      const resp = await fetchWithTimeout(
        `${baseUrl}/v0/me`,
        {
          method: 'GET',
          headers: buildHeaders(token),
        },
        8000
      );
      if (resp.status === 401 || resp.status === 403) {
        return {
          configured: true,
          connected: false,
          user: null,
          lastSyncAt,
          autoSync: Boolean(settings.bangumiAutoSync),
          syncEpisodes: settings.bangumiSyncEpisodes !== false,
          error: 'Bangumi Access Token 无效或已过期',
        };
      }
      if (!resp.ok) {
        return {
          configured: true,
          connected: false,
          user: null,
          lastSyncAt,
          autoSync: Boolean(settings.bangumiAutoSync),
          syncEpisodes: settings.bangumiSyncEpisodes !== false,
          error: `Bangumi 认证服务返回 HTTP ${resp.status}`,
        };
      }
      const data = /** @type {any} */ (await resp.json());
      const user = {
        id: Number(data.id || 0),
        username: String(data.username || ''),
        nickname: String(data.nickname || data.username || ''),
        avatar: String(data.avatar?.medium || data.avatar?.large || data.avatar?.small || ''),
        url: String(data.url || (data.username ? `https://bgm.tv/user/${data.username}` : '')),
      };
      const result = { configured: true, connected: true, user };
      cachedMe = { tokenHash: hash, expiresAt: Date.now() + 10 * 60 * 1000, result };
      return {
        ...result,
        lastSyncAt,
        autoSync: Boolean(settings.bangumiAutoSync),
        syncEpisodes: settings.bangumiSyncEpisodes !== false,
      };
    } catch (err) {
      return {
        configured: true,
        connected: false,
        user: null,
        lastSyncAt,
        autoSync: Boolean(settings.bangumiAutoSync),
        syncEpisodes: settings.bangumiSyncEpisodes !== false,
        error: `连接 Bangumi 失败：${err.message}`,
      };
    }
  }

  async function fetchSubjectMainEpisodes(subjectId, token) {
    const cacheKey = `bgm:sync:eps:${subjectId}`;
    const cached = store.getCache(cacheKey);
    if (Array.isArray(cached) && cached.length > 0) return cached;

    const episodes = [];
    for (let offset = 0; offset < 600; offset += 200) {
      const resp = await fetchWithTimeout(
        `${baseUrl}/v0/episodes?subject_id=${subjectId}&type=0&limit=200&offset=${offset}`,
        {
          method: 'GET',
          headers: buildHeaders(token),
        },
        9000
      );
      if (!resp.ok) {
        if (offset === 0) throw new Error(`拉取 Bangumi 剧集列表失败 (HTTP ${resp.status})`);
        break;
      }
      const data = /** @type {any} */ (await resp.json());
      const rows = Array.isArray(data?.data) ? data.data : [];
      for (const ep of rows) {
        if (!ep?.id) continue;
        episodes.push({
          id: Number(ep.id),
          sort: Number(ep.sort ?? ep.ep ?? 0),
          ep: Number(ep.ep ?? ep.sort ?? 0),
        });
      }
      const total = Number(data?.total || rows.length);
      if (rows.length < 200 || offset + rows.length >= total) break;
    }

    if (episodes.length > 0) {
      store.setCache(cacheKey, episodes, 6 * 60 * 60 * 1000);
    }
    return episodes;
  }

  async function pushFavoriteStatus(animeId, status) {
    const cleanId = String(animeId || '').trim();
    if (!/^\d+$/.test(cleanId)) {
      return { ok: false, skipped: true, reason: '非 Bangumi 数字条目 ID' };
    }
    const token = getToken();
    if (!token) {
      /** @type {import('../types/animer.d.ts').HttpError} */
      const err = new Error('未配置 Bangumi Access Token');
      err.statusCode = 400;
      throw err;
    }

    const bgmType = localStatusToBgmType(status);
    const resp = await fetchWithTimeout(
      `${baseUrl}/v0/users/-/collections/${cleanId}`,
      {
        method: 'POST',
        headers: buildHeaders(token, true),
        body: JSON.stringify({ type: bgmType }),
      },
      9000
    );
    if (!resp.ok) {
      /** @type {import('../types/animer.d.ts').HttpError} */
      const err = new Error(`推送 Bangumi 收藏状态失败 (HTTP ${resp.status})`);
      err.statusCode = resp.status === 401 || resp.status === 403 ? 401 : 502;
      throw err;
    }
    return { ok: true, subjectId: Number(cleanId), type: bgmType };
  }

  async function pushEpisodeWatched(animeId, episodeNumber) {
    const cleanId = String(animeId || '').trim();
    const epNum = Number(episodeNumber);
    if (!/^\d+$/.test(cleanId) || !Number.isFinite(epNum) || epNum <= 0) {
      return { ok: false, skipped: true, reason: '无效的 Bangumi 条目或集数' };
    }
    const token = getToken();
    if (!token) {
      /** @type {import('../types/animer.d.ts').HttpError} */
      const err = new Error('未配置 Bangumi Access Token');
      err.statusCode = 400;
      throw err;
    }

    const episodes = await fetchSubjectMainEpisodes(cleanId, token);
    const match =
      episodes.find((e) => e.sort === epNum) ||
      episodes.find((e) => e.ep === epNum) ||
      (epNum >= 1 && epNum <= episodes.length ? episodes[epNum - 1] : null);
    if (!match?.id) {
      return { ok: false, skipped: true, reason: `未找到第 ${epNum} 话对应的 Bangumi 剧集 ID` };
    }

    const resp = await fetchWithTimeout(
      `${baseUrl}/v0/users/-/collections/-/episodes/${match.id}`,
      {
        method: 'PUT',
        headers: buildHeaders(token, true),
        body: JSON.stringify({ type: 2 }),
      },
      9000
    );
    if (!resp.ok) {
      /** @type {import('../types/animer.d.ts').HttpError} */
      const err = new Error(`同步 Bangumi 点格子失败 (HTTP ${resp.status})`);
      err.statusCode = resp.status === 401 || resp.status === 403 ? 401 : 502;
      throw err;
    }
    autoPushedEpisodes.add(`${cleanId}:${epNum}`);
    return { ok: true, subjectId: Number(cleanId), episodeNumber: epNum, bgmEpisodeId: match.id };
  }

  function maybeAutoPushFavorite(animeId, status) {
    const settings = store.getSettings();
    if (!settings.bangumiAutoSync || !getToken()) return;
    if (!/^\d+$/.test(String(animeId || ''))) return;
    pushFavoriteStatus(animeId, status).catch((err) => {
      logger?.warn?.('bangumi-sync', `Auto push favorite failed for ${animeId}: ${err.message}`);
    });
  }

  function maybeAutoPushEpisode(animeId, episodeNumber) {
    const settings = store.getSettings();
    if (!settings.bangumiAutoSync || settings.bangumiSyncEpisodes === false || !getToken()) return;
    const cleanId = String(animeId || '').trim();
    const epNum = Number(episodeNumber);
    if (!/^\d+$/.test(cleanId) || !Number.isFinite(epNum) || epNum <= 0) return;
    const key = `${cleanId}:${epNum}`;
    if (autoPushedEpisodes.has(key)) return;
    autoPushedEpisodes.add(key);
    pushEpisodeWatched(cleanId, epNum).catch((err) => {
      autoPushedEpisodes.delete(key);
      logger?.warn?.('bangumi-sync', `Auto push episode failed for ${key}: ${err.message}`);
    });
  }

  async function fetchAllRemoteCollections(username, token) {
    const map = new Map();
    const pageLimit = 50;
    const maxPages = 8; // up to 400 anime collections
    for (let page = 0; page < maxPages; page++) {
      const offset = page * pageLimit;
      const url = `${baseUrl}/v0/users/${encodeURIComponent(username)}/collections?subject_type=2&limit=${pageLimit}&offset=${offset}`;
      const resp = await fetchWithTimeout(url, { method: 'GET', headers: buildHeaders(token) }, 10000);
      if (!resp.ok) {
        throw new Error(`拉取 Bangumi 收藏列表失败 (HTTP ${resp.status})`);
      }
      const data = /** @type {any} */ (await resp.json());
      const rows = Array.isArray(data?.data) ? data.data : [];
      for (const entry of rows) {
        if (!entry?.subject_id) continue;
        map.set(String(entry.subject_id), entry);
      }
      const total = Number(data?.total || rows.length);
      if (rows.length < pageLimit || offset + rows.length >= total) break;
    }
    return map;
  }

  async function syncCollections({ direction = 'both' } = {}) {
    const safeDir = ['pull', 'push', 'both'].includes(direction) ? direction : 'both';
    const token = getToken();
    if (!token) {
      /** @type {import('../types/animer.d.ts').HttpError} */
      const err = new Error('请先在「设置 → Bangumi 账号双向同步」中填写个人 Access Token');
      err.statusCode = 400;
      throw err;
    }

    const auth = await getAuthStatus({ forceRefresh: true });
    if (!auth.connected || !auth.user?.username) {
      /** @type {import('../types/animer.d.ts').HttpError} */
      const err = new Error(auth.error || 'Bangumi Token 验证失败，请检查令牌是否有效');
      err.statusCode = 401;
      throw err;
    }

    const remoteMap = await fetchAllRemoteCollections(auth.user.username, token);
    const localFavs = store.listFavorites('all');
    const localMap = new Map(localFavs.map((f) => [String(f.anime_id), f]));

    let pulled = 0;
    let updatedLocal = 0;
    let pushed = 0;
    let pushedEpisodes = 0;
    const errors = [];

    // 1. Pull remote Bangumi collections -> local SQLite
    if (safeDir === 'pull' || safeDir === 'both') {
      for (const [aid, entry] of remoteMap.entries()) {
        const mapped = mapBgmCollectionToLocalFavorite(entry);
        if (!mapped) continue;
        const local = localMap.get(aid);
        const remoteTs = Date.parse(entry.updated_at || '') || 0;

        if (!local) {
          const saved = store.upsertFavorite(mapped);
          localMap.set(aid, saved);
          pulled++;
        } else if (remoteTs > Number(local.updated_at || 0) && local.status !== mapped.status) {
          const saved = store.upsertFavorite({
            ...local,
            ...mapped,
            cover: mapped.cover || local.cover,
          });
          localMap.set(aid, saved);
          updatedLocal++;
        }

        // Pull remote ep_status into local watch_history if local has not reached that episode yet
        const remoteEp = Number(entry.ep_status || 0);
        if (remoteEp > 0) {
          const localHist = typeof store.getAnimeProgress === 'function' ? store.getAnimeProgress(aid) : [];
          const maxLocalEp = localHist.reduce((m, h) => Math.max(m, Number(h.episode_number || 0)), 0);
          if (maxLocalEp < remoteEp) {
            store.upsertProgress({
              anime_id: aid,
              episode_number: remoteEp,
              episode_title: `第 ${remoteEp} 话`,
              anime_title: mapped.title,
              anime_title_cn: mapped.title_cn,
              cover: mapped.cover,
              source_id: '',
              source_name: 'Bangumi 同步',
              route_name: '',
              stream_url: '',
              position_sec: 0,
              duration_sec: 0,
            });
          }
        }
      }
    }

    // 2. Push local favorites & watched episodes -> remote Bangumi
    if (safeDir === 'push' || safeDir === 'both') {
      for (const fav of localFavs) {
        const aid = String(fav.anime_id || '');
        if (!/^\d+$/.test(aid)) continue;
        const remote = remoteMap.get(aid);
        const remoteTs = remote ? Date.parse(remote.updated_at || '') || 0 : 0;
        const remoteStatus = remote ? bgmTypeToLocalStatus(remote.type) : null;

        const shouldPushStatus =
          !remote || (Number(fav.updated_at || 0) > remoteTs && remoteStatus !== fav.status);

        if (shouldPushStatus) {
          try {
            await pushFavoriteStatus(aid, fav.status);
            pushed++;
          } catch (err) {
            errors.push(`条目 #${aid} 同步收藏失败：${err.message}`);
          }
        }
      }

      // Push completed local episodes (>=85% watched) that exceed remote ep_status (capped at 20 per sync)
      const settings = store.getSettings();
      if (settings.bangumiSyncEpisodes !== false) {
        const recentHistory = store.listHistory(120, false);
        const toPushEps = [];
        const seenEp = new Set();
        for (const h of recentHistory) {
          const aid = String(h.anime_id || '');
          const epNum = Number(h.episode_number || 0);
          if (!/^\d+$/.test(aid) || epNum <= 0) continue;
          const completed = Number(h.duration_sec || 0) > 30 && Number(h.position_sec || 0) / Number(h.duration_sec) >= 0.85;
          if (!completed) continue;
          const remoteEp = Number(remoteMap.get(aid)?.ep_status || 0);
          if (epNum <= remoteEp) continue;
          const key = `${aid}:${epNum}`;
          if (seenEp.has(key)) continue;
          seenEp.add(key);
          toPushEps.push({ aid, epNum });
          if (toPushEps.length >= 20) break;
        }

        for (const item of toPushEps) {
          try {
            const res = await pushEpisodeWatched(item.aid, item.epNum);
            if (res.ok) pushedEpisodes++;
          } catch (err) {
            errors.push(`条目 #${item.aid} 第 ${item.epNum} 话点格子失败：${err.message}`);
          }
        }
      }
    }

    const syncedAt = Date.now();
    store.updateSettings({
      bangumiLastSyncAt: syncedAt,
      bangumiUsername: auth.user.username,
    });
    logger?.info?.(
      'bangumi-sync',
      `Sync (${safeDir}) completed for @${auth.user.username}: pulled=${pulled}, updatedLocal=${updatedLocal}, pushed=${pushed}, pushedEpisodes=${pushedEpisodes}`
    );

    return {
      ok: true,
      direction: safeDir,
      user: auth.user,
      pulled,
      updatedLocal,
      pushed,
      pushedEpisodes,
      totalRemote: remoteMap.size,
      totalLocal: localMap.size,
      syncedAt,
      errors,
    };
  }

  return {
    getAuthStatus,
    pushFavoriteStatus,
    pushEpisodeWatched,
    maybeAutoPushFavorite,
    maybeAutoPushEpisode,
    syncCollections,
  };
}
