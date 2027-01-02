import crypto from 'node:crypto';
import { fetchWithTimeout } from '../../../utils/http.js';
import { extractBestKeywords, extractEpisodeNumber, stripSeasonSuffix, titleSimilarity } from '../../../utils/text.js';
import { detectOriginPlatform, intColorToHex, mapDanmakuMode, pickEpisodeByNumber } from '../common.js';

/**
 * Generates official Dandanplay Open API v2 signature:
 * base64(sha256(AppId + Timestamp + Path + AppSecret))
 */
export function generateDandanSignature(appId, timestamp, apiPath, appSecret) {
  const payload = `${appId}${timestamp}${apiPath}${appSecret}`;
  return crypto.createHash('sha256').update(payload, 'utf8').digest('base64');
}

export function parseDandanComments(rawComments = []) {
  const list = [];
  for (const item of rawComments) {
    const pParts = String(item.p || '').split(',');
    const time = Number(pParts[0] || 0);
    const mode = mapDanmakuMode(pParts[1] || 1);
    const color = intColorToHex(pParts[2] ?? 16777215);
    const userId = pParts[3] || '';
    const originPlatform = detectOriginPlatform(userId);
    const text = String(item.m || '').trim();
    if (!text || !Number.isFinite(time)) continue;
    list.push({
      id: item.cid || `${time}-${list.length}`,
      time,
      mode,
      color,
      text,
      source: 'dandanplay',
      originPlatform,
    });
  }
  return list.sort((a, b) => a.time - b.time);
}

export function createDandanplayProvider({ store, getCredentials }) {
  function buildAuthHeaders(apiPath) {
    const { appId, appSecret } = getCredentials();
    const headers = { Accept: 'application/json' };
    if (appId && appSecret) {
      const timestamp = Math.floor(Date.now() / 1000);
      const signature = generateDandanSignature(appId, timestamp, apiPath.toLowerCase(), appSecret);
      headers['X-AppId'] = appId;
      headers['X-Timestamp'] = String(timestamp);
      headers['X-Signature'] = signature;
    }
    return headers;
  }

  async function requestDandan(apiPath, queryParams = {}) {
    const { baseUrl, appId, appSecret, isOfficialHost } = getCredentials();
    if (isOfficialHost && (!appId || !appSecret)) {
      /** @type {import('../../../types/animer.d.ts').HttpError} */
      const err = new Error('未配置弹弹play AppId / AppSecret');
      err.code = 'MISSING_CREDENTIALS';
      throw err;
    }

    const url = new URL(`${baseUrl}${apiPath}`);
    for (const [k, v] of Object.entries(queryParams)) {
      if (v !== undefined && v !== null && v !== '') {
        url.searchParams.set(k, String(v));
      }
    }

    const resp = await fetchWithTimeout(
      url.toString(),
      {
        method: 'GET',
        headers: buildAuthHeaders(apiPath),
      },
      10000
    );

    if (resp.status === 401 || resp.status === 403) {
      const detail = resp.headers.get('x-error-message') || `HTTP ${resp.status}`;
      /** @type {import('../../../types/animer.d.ts').HttpError} */
      const err = new Error(`弹弹play 鉴权失败 (${detail})`);
      err.code = 'AUTH_FAILED';
      throw err;
    }
    if (resp.status === 429) {
      throw new Error('弹弹play 请求频率受限 (HTTP 429)，已自动切换备用弹幕源');
    }
    if (!resp.ok) {
      throw new Error(`弹弹play API 错误: HTTP ${resp.status}`);
    }

    const text = await resp.text();
    if (!text.trim()) {
      throw new Error('弹弹play 返回空响应');
    }
    const data = JSON.parse(text);
    if (data && data.success === false) {
      throw new Error(data.errorMessage || `弹弹play 错误码 ${data.errorCode}`);
    }
    return data;
  }

  async function getDandanByBangumiId(bgmId) {
    const numericId = Number(bgmId);
    if (!Number.isFinite(numericId) || numericId <= 0) return null;
    const cacheKey = `ddp:bgmtv:${numericId}`;
    const cached = store.getCache(cacheKey);
    if (cached) return cached;

    const data = await requestDandan(`/api/v2/bangumi/bgmtv/${numericId}`);
    const bangumi = data?.bangumi;
    if (!bangumi || !Array.isArray(bangumi.episodes) || bangumi.episodes.length === 0) {
      return null;
    }
    const out = {
      provider: 'dandanplay',
      animeId: bangumi.animeId,
      animeTitle: bangumi.animeTitle || '',
      episodes: bangumi.episodes.map((ep, idx) => ({
        provider: 'dandanplay',
        episodeId: ep.episodeId,
        number: extractEpisodeNumber(ep.episodeNumber || ep.episodeTitle, idx + 1),
        episodeNumber: ep.episodeNumber,
        episodeTitle: ep.episodeTitle || '',
      })),
    };
    store.setCache(cacheKey, out, 12 * 60 * 60 * 1000);
    return out;
  }

  /**
   * Kazumi's `dandanAPIInfo` (/api/v2/bangumi/{animeId}): fetches full episode list
   * for a selected Dandanplay anime (used by 2-step picker and sticky series binding).
   */
  async function getDandanBangumiEpisodes(dandanAnimeId) {
    const numericId = Number(dandanAnimeId);
    if (!Number.isFinite(numericId) || numericId <= 0) return null;
    const cacheKey = `ddp:anime:${numericId}`;
    const cached = store.getCache(cacheKey);
    if (cached) return cached;

    const data = await requestDandan(`/api/v2/bangumi/${numericId}`);
    const bangumi = data?.bangumi;
    if (!bangumi || !Array.isArray(bangumi.episodes) || bangumi.episodes.length === 0) {
      return null;
    }
    const out = {
      provider: 'dandanplay',
      animeId: bangumi.animeId || numericId,
      animeTitle: bangumi.animeTitle || '',
      episodes: bangumi.episodes.map((ep, idx) => ({
        provider: 'dandanplay',
        episodeId: ep.episodeId,
        number: extractEpisodeNumber(ep.episodeNumber || ep.episodeTitle, idx + 1),
        episodeNumber: ep.episodeNumber,
        episodeTitle: ep.episodeTitle || '',
      })),
    };
    store.setCache(cacheKey, out, 12 * 60 * 60 * 1000);
    return out;
  }

  async function searchDandanEpisodes(keyword, episodeNumber = '') {
    const q = String(keyword || '').trim();
    if (!q) return { animes: [] };

    const cacheKey = `ddp:search:${q.toLowerCase()}:${episodeNumber}`;
    const cached = store.getCache(cacheKey);
    if (cached && Array.isArray(cached.animes) && cached.animes.length > 0) return cached;

    let data = await requestDandan('/api/v2/search/episodes', {
      anime: q,
      ...(episodeNumber ? { episode: String(episodeNumber) } : {}),
    });

    // If passing episode filter returned 0 hits (common for Season 2 / OVA / movies), retry without episode filter
    if (episodeNumber && (!Array.isArray(data.animes) || data.animes.length === 0)) {
      data = await requestDandan('/api/v2/search/episodes', { anime: q });
    }

    const animes = (data.animes || []).map((a) => ({
      provider: 'dandanplay',
      animeId: a.animeId,
      animeTitle: a.animeTitle,
      type: a.type,
      typeDescription: a.typeDescription || '',
      episodes: (a.episodes || []).map((ep, idx) => ({
        provider: 'dandanplay',
        episodeId: ep.episodeId,
        number: extractEpisodeNumber(ep.episodeTitle, idx + 1),
        episodeTitle: ep.episodeTitle,
      })),
    }));

    const out = { animes };
    if (animes.length > 0) {
      store.setCache(cacheKey, out, 4 * 60 * 60 * 1000);
    }
    return out;
  }

  async function getDandanComments(episodeId, { withRelated = true, chConvert = null } = {}) {
    const epId = Number(episodeId);
    if (!Number.isFinite(epId) || epId <= 0) {
      throw new Error('无效的弹幕库 episodeId');
    }

    const settings = store.getSettings();
    const conv = chConvert !== null ? Number(chConvert) : Number(settings.danmakuChConvert ?? 1);
    const safeConv = [0, 1, 2].includes(conv) ? conv : 1;

    const cacheKey = `ddp:comment:${epId}:${withRelated ? '1' : '0'}:c${safeConv}`;
    const cached = store.getCache(cacheKey);
    if (cached && cached.count > 0) return cached;

    const data = await requestDandan(`/api/v2/comment/${epId}`, {
      withRelated: withRelated ? 'true' : 'false',
      chConvert: String(safeConv),
    });

    const comments = parseDandanComments(data.comments || []);
    const out = {
      episodeId: epId,
      count: comments.length,
      comments,
      source: 'dandanplay',
    };
    if (comments.length > 0) {
      store.setCache(cacheKey, out, 6 * 60 * 60 * 1000);
    }
    return out;
  }

  async function tryAutoMatchDandan({ animeId, title, titleCn, epNum, displayTitle }) {
    // 1. Exact Bangumi Subject ID match first (zero title ambiguity!)
    if (animeId && /^\d+$/.test(String(animeId))) {
      try {
        const bgmHit = await getDandanByBangumiId(Number(animeId));
        if (bgmHit && bgmHit.episodes.length > 0) {
          const picked = pickEpisodeByNumber(
            bgmHit.episodes.map((e) => ({ ...e, number: extractEpisodeNumber(e.episodeNumber || e.episodeTitle, 0) })),
            epNum,
            (e) => e.episodeTitle
          );
          if (picked) {
            const loaded = await getDandanComments(picked.episodeId);
            return {
              matched: true,
              mode: 'auto-bgmid',
              episodeId: picked.episodeId,
              animeTitle: bgmHit.animeTitle || displayTitle,
              episodeTitle: picked.episodeTitle || `第 ${epNum} 话`,
              offsetSec: 0,
              count: loaded.count,
              comments: loaded.comments,
              source: 'dandanplay',
            };
          }
        }
      } catch (err) {
        if (err.code === 'MISSING_CREDENTIALS' || err.code === 'AUTH_FAILED') throw err;
        // fall through to keyword search
      }
    }

    // 2. Title keyword search
    const keywords = extractBestKeywords({ title, titleCn });
    if (keywords.length > 0) {
      const stripped = stripSeasonSuffix(keywords[0]);
      if (stripped && !keywords.includes(stripped)) keywords.push(stripped);
    }

    for (const kw of keywords) {
      const res = await searchDandanEpisodes(kw, epNum);
      const candidates = [];
      for (const anime of res.animes || []) {
        const score = Math.max(
          titleSimilarity(displayTitle, anime.animeTitle),
          titleSimilarity(title || '', anime.animeTitle),
          titleSimilarity(kw, anime.animeTitle)
        );
        const picked = pickEpisodeByNumber(anime.episodes || [], epNum, (e) => e.episodeTitle);
        if (picked) {
          candidates.push({
            score,
            animeId: anime.animeId,
            animeTitle: anime.animeTitle,
            episodeId: picked.episodeId,
            episodeTitle: picked.episodeTitle,
          });
        }
      }
      if (candidates.length > 0) {
        candidates.sort((a, b) => b.score - a.score);
        const best = candidates[0];
        const loaded = await getDandanComments(best.episodeId);
        return {
          matched: true,
          mode: 'auto',
          episodeId: best.episodeId,
          animeTitle: best.animeTitle,
          episodeTitle: best.episodeTitle,
          offsetSec: 0,
          count: loaded.count,
          comments: loaded.comments,
          source: 'dandanplay',
        };
      }
    }

    return null;
  }

  return {
    getByBangumiId: getDandanByBangumiId,
    getAnimeEpisodes: getDandanBangumiEpisodes,
    searchEpisodes: searchDandanEpisodes,
    getComments: getDandanComments,
    tryAutoMatch: tryAutoMatchDandan,
  };
}
