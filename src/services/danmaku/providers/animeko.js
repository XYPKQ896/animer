import { DEFAULT_USER_AGENT, fetchWithTimeout } from '../../../utils/http.js';
import { extractBestKeywords, stripSeasonSuffix, titleSimilarity } from '../../../utils/text.js';
import { argbIntToHex, pickEpisodeByNumber } from '../common.js';

/**
 * Parses Animeko public danmaku server JSON payload:
 * { danmakuList: [{ id, senderId, danmakuInfo: { playTime (ms), color (signed ARGB32), text, location } }] }
 */
export function parseAnimekoComments(rawPayload) {
  const rows = Array.isArray(rawPayload)
    ? rawPayload
    : Array.isArray(rawPayload?.danmakuList)
      ? rawPayload.danmakuList
      : [];
  const list = [];
  for (let i = 0; i < rows.length; i++) {
    const item = rows[i];
    const info = item?.danmakuInfo;
    if (!info) continue;
    const text = String(info.text ?? '').trim();
    const playTimeMs = Number(info.playTime);
    if (!text || !Number.isFinite(playTimeMs) || playTimeMs < 0) continue;
    const loc = String(info.location || 'NORMAL').toUpperCase();
    const mode = loc === 'TOP' ? 'top' : loc === 'BOTTOM' ? 'bottom' : 'scroll';
    const color = argbIntToHex(info.color ?? -1);
    list.push({
      id: `animeko-${item.id || i}-${playTimeMs}`,
      time: playTimeMs / 1000,
      mode,
      color,
      text,
      source: 'animeko',
      originPlatform: 'animeko',
    });
  }
  return list.sort((a, b) => a.time - b.time);
}

export function createAnimekoProvider({ config, store }) {
  const bangumiBase = (config.bangumiBaseUrl || process.env.BANGUMI_API_BASE || 'https://api.bgm.tv').replace(/\/$/, '');
  const bangumiUserAgent = config.bangumiUserAgent || DEFAULT_USER_AGENT;
  const animekoApiBases = (
    Array.isArray(config.animekoApiBases) && config.animekoApiBases.length > 0
      ? config.animekoApiBases
      : [
          'https://danmaku-cn.myani.org',
          'https://api.animeko.org',
          'https://danmaku-global.myani.org',
          'https://s1.animeko.openani.org',
        ]
  ).map((u) => String(u).replace(/\/$/, ''));

  function buildBangumiHeaders() {
    const settings = store.getSettings();
    const token = (settings.bangumiToken || config.envBangumiToken || '').trim();
    const headers = {
      'User-Agent': bangumiUserAgent,
      Accept: 'application/json',
    };
    if (token) headers.Authorization = `Bearer ${token}`;
    return headers;
  }

  async function getAnimekoAnimeEpisodes(subjectId, animeTitleHint = '') {
    const numId = Number(subjectId);
    if (!Number.isFinite(numId) || numId <= 0) return null;

    const cacheKey = `animeko:subject:${numId}`;
    const cached = store.getCache(cacheKey);
    if (cached && Array.isArray(cached.episodes) && cached.episodes.length > 0) {
      if (animeTitleHint && (!cached.animeTitle || cached.animeTitle.startsWith('Bangumi #'))) {
        return { ...cached, animeTitle: animeTitleHint };
      }
      return cached;
    }

    const headers = buildBangumiHeaders();
    const episodes = [];
    const seen = new Set();

    for (let offset = 0; offset < 2000; offset += 200) {
      const resp = await fetchWithTimeout(
        `${bangumiBase}/v0/episodes?subject_id=${numId}&type=0&limit=200&offset=${offset}`,
        { headers },
        9000
      );
      if (!resp.ok) {
        if (offset === 0) throw new Error(`Bangumi 剧集接口返回 HTTP ${resp.status}`);
        break;
      }
      const data = /** @type {any} */ (await resp.json());
      const rows = Array.isArray(data?.data) ? data.data : [];
      for (let i = 0; i < rows.length; i++) {
        const ep = rows[i];
        const epId = Number(ep?.id || 0);
        if (!epId || seen.has(epId)) continue;
        seen.add(epId);
        const sortNum = Number(ep.sort ?? ep.ep ?? episodes.length + 1);
        const epName = String(ep.name_cn || ep.name || '').trim();
        const label = Number.isFinite(sortNum) ? String(sortNum) : String(episodes.length + 1);
        episodes.push({
          provider: 'animeko',
          episodeId: epId,
          bgmEpId: epId,
          number: Number.isFinite(sortNum) ? sortNum : episodes.length + 1,
          title: label,
          episodeTitle: epName ? `第 ${label} 话 · ${epName}` : `第 ${label} 话`,
        });
      }
      const total = Number(data?.total || rows.length);
      if (rows.length < 200 || offset + rows.length >= total) break;
    }

    if (episodes.length === 0) return null;

    let animeTitle = String(animeTitleHint || '').trim();
    if (!animeTitle) {
      try {
        const subResp = await fetchWithTimeout(`${bangumiBase}/v0/subjects/${numId}`, { headers }, 6000);
        if (subResp.ok) {
          const sub = /** @type {any} */ (await subResp.json().catch(() => null));
          animeTitle = String(sub?.name_cn || sub?.name || '').trim();
        }
      } catch {
        // optional title lookup
      }
    }

    const out = {
      provider: 'animeko',
      animeId: numId,
      subjectId: numId,
      animeTitle: animeTitle || `Bangumi #${numId}`,
      episodes: episodes.sort((a, b) => a.number - b.number),
    };
    store.setCache(cacheKey, out, 6 * 60 * 60 * 1000);
    return out;
  }

  async function searchAnimekoAnime(keyword) {
    const q = String(keyword || '').trim();
    if (!q) return { animes: [] };

    const cacheKey = `animeko:search:${q.toLowerCase()}`;
    const cached = store.getCache(cacheKey);
    if (cached && Array.isArray(cached.animes) && cached.animes.length > 0) {
      return cached;
    }

    const headers = {
      ...buildBangumiHeaders(),
      'Content-Type': 'application/json',
    };
    const resp = await fetchWithTimeout(
      `${bangumiBase}/v0/search/subjects?limit=15&offset=0`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ keyword: q, filter: { type: [2] } }),
      },
      9000
    );
    if (!resp.ok) {
      throw new Error(`Bangumi 搜索接口返回 HTTP ${resp.status}`);
    }
    const data = /** @type {any} */ (await resp.json());
    const rows = Array.isArray(data?.data) ? data.data : [];
    const scored = [];
    const seen = new Set();
    for (const item of rows) {
      const id = Number(item?.id || 0);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const animeTitle = String(item.name_cn || item.name || '').trim();
      if (!animeTitle) continue;
      const score = Math.max(
        titleSimilarity(q, animeTitle),
        titleSimilarity(q, String(item.name || ''))
      );
      scored.push({ id, animeTitle, score });
    }
    scored.sort((a, b) => b.score - a.score);

    const animes = [];
    for (const item of scored.slice(0, 3)) {
      try {
        const full = await getAnimekoAnimeEpisodes(item.id, item.animeTitle);
        if (full && full.episodes.length > 0) {
          animes.push(full);
        }
      } catch {
        // skip inaccessible subject
      }
    }

    const out = { animes };
    if (animes.length > 0) {
      store.setCache(cacheKey, out, 4 * 60 * 60 * 1000);
    }
    return out;
  }

  async function getAnimekoCommentsByEpId(epId) {
    const numId = Number(epId);
    if (!Number.isFinite(numId) || numId <= 0) {
      throw new Error('无效的 Bangumi / Animeko 剧集 ID');
    }

    const cacheKey = `animeko:comment:${numId}`;
    const cached = store.getCache(cacheKey);
    if (cached && cached.count > 0) return cached;

    let lastErr = null;
    for (const base of animekoApiBases) {
      try {
        const resp = await fetchWithTimeout(
          `${base}/v1/danmaku/${numId}`,
          {
            headers: {
              'User-Agent': bangumiUserAgent,
              Accept: 'application/json',
            },
          },
          9000
        );
        if (!resp.ok) {
          lastErr = new Error(`Animeko 节点返回 HTTP ${resp.status}`);
          continue;
        }
        const json = /** @type {any} */ (await resp.json());
        if (!json || !Array.isArray(json.danmakuList)) {
          lastErr = new Error('Animeko 响应缺少 danmakuList');
          continue;
        }
        const comments = parseAnimekoComments(json);
        const out = {
          episodeId: numId,
          bgmEpId: numId,
          count: comments.length,
          comments,
          source: 'animeko',
        };
        if (comments.length > 0) {
          store.setCache(cacheKey, out, 6 * 60 * 60 * 1000);
        }
        return out;
      } catch (err) {
        lastErr = err;
      }
    }

    throw new Error(`拉取 Animeko 弹幕失败：${lastErr?.message || '所有镜像节点均不可达'}`);
  }

  async function tryAutoMatchAnimeko({ animeId, title, titleCn, epNum, displayTitle }) {
    let lastErr = null;

    // 1. Exact Bangumi Subject ID -> Bangumi Episode ID (zero title ambiguity!)
    if (animeId && /^\d+$/.test(String(animeId))) {
      try {
        const season = await getAnimekoAnimeEpisodes(Number(animeId), displayTitle);
        if (season && season.episodes.length > 0) {
          const picked = pickEpisodeByNumber(season.episodes, epNum, (e) => e.title);
          if (picked?.episodeId) {
            const loaded = await getAnimekoCommentsByEpId(picked.episodeId);
            if (loaded.count > 0) {
              return {
                matched: true,
                mode: 'auto-animeko-bgmid',
                episodeId: picked.episodeId,
                bgmEpId: picked.episodeId,
                animeTitle: season.animeTitle || displayTitle,
                episodeTitle: picked.episodeTitle || `第 ${epNum} 话`,
                offsetSec: 0,
                count: loaded.count,
                comments: loaded.comments,
                source: 'animeko',
              };
            }
          }
        }
      } catch (err) {
        lastErr = err;
      }
    }

    // 2. Fallback: Bangumi keyword search (for non-numeric local source animeId or alias matching)
    const keywords = extractBestKeywords({ title, titleCn });
    if (keywords.length > 0) {
      const stripped = stripSeasonSuffix(keywords[0]);
      if (stripped && !keywords.includes(stripped)) keywords.push(stripped);
    }

    for (const kw of keywords) {
      let res;
      try {
        res = await searchAnimekoAnime(kw);
      } catch (err) {
        lastErr = err;
        continue;
      }
      const candidates = [];
      for (const season of res.animes || []) {
        if (animeId && String(season.animeId) === String(animeId)) continue;
        const score = Math.max(
          titleSimilarity(displayTitle, season.animeTitle),
          titleSimilarity(title || '', season.animeTitle),
          titleSimilarity(kw, season.animeTitle)
        );
        const picked = pickEpisodeByNumber(season.episodes || [], epNum, (e) => e.title);
        if (picked?.episodeId) {
          candidates.push({
            score,
            episodeId: picked.episodeId,
            animeTitle: season.animeTitle,
            episodeTitle: picked.episodeTitle,
          });
        }
      }
      if (candidates.length > 0) {
        candidates.sort((a, b) => b.score - a.score);
        const viable = candidates.filter((c) => c.score >= 0.25).slice(0, 3);
        for (const best of viable) {
          try {
            const loaded = await getAnimekoCommentsByEpId(best.episodeId);
            if (loaded.count > 0) {
              return {
                matched: true,
                mode: 'auto-animeko',
                episodeId: best.episodeId,
                bgmEpId: best.episodeId,
                animeTitle: best.animeTitle,
                episodeTitle: best.episodeTitle,
                offsetSec: 0,
                count: loaded.count,
                comments: loaded.comments,
                source: 'animeko',
              };
            }
          } catch (err) {
            lastErr = err;
          }
        }
      }
    }

    if (lastErr) throw lastErr;
    return null;
  }

  return {
    getAnimeEpisodes: getAnimekoAnimeEpisodes,
    search: searchAnimekoAnime,
    getCommentsByEpId: getAnimekoCommentsByEpId,
    tryAutoMatch: tryAutoMatchAnimeko,
  };
}
