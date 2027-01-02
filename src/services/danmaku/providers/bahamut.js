import { DEFAULT_USER_AGENT, fetchWithTimeout } from '../../../utils/http.js';
import { extractBestKeywords, extractEpisodeNumber, stripSeasonSuffix, titleSimilarity } from '../../../utils/text.js';
import { pickEpisodeByNumber, stripHtmlTags, toTraditionalAnimeText } from '../common.js';

const BAHAMUT_MOBILE_UA = 'Anime/2.29.2 (7N5749MM3F.tw.com.gamer.anime; build:972; iOS 26.0.0) Alamofire/5.6.4';

/**
 * Parses Bahamut Animation Crazy (`ani.gamer.com.tw/ajax/danmuGet.php`) JSON danmaku items:
 * `time` is in deciseconds (1/10s), `position`: 0=scroll, 1=top, 2=bottom.
 */
export function parseBahamutComments(rawList = []) {
  if (!Array.isArray(rawList)) return [];
  const list = [];
  for (let i = 0; i < rawList.length; i++) {
    const item = rawList[i];
    if (!item) continue;
    const text = String(item.text || '').trim();
    const rawTime = Number(item.time);
    if (!text || !Number.isFinite(rawTime) || rawTime < 0) continue;
    const pos = Number(item.position ?? 0);
    const mode = pos === 1 ? 'top' : pos === 2 ? 'bottom' : 'scroll';
    const rawColor = String(item.color || '#ffffff').trim();
    const color = /^#[0-9a-f]{6}$/i.test(rawColor)
      ? rawColor.toLowerCase()
      : /^[0-9a-f]{6}$/i.test(rawColor)
        ? `#${rawColor.toLowerCase()}`
        : '#ffffff';
    list.push({
      id: `gamer-${item.sn || i}-${rawTime}`,
      time: rawTime / 10,
      mode,
      color,
      text,
      source: 'gamer',
      originPlatform: 'gamer',
    });
  }
  return list.sort((a, b) => a.time - b.time);
}

export function createBahamutProvider({ config, store }) {
  const bahamutApiBase = (config.bahamutApiBase || process.env.BAHAMUT_API_BASE || 'https://api.gamer.com.tw').replace(/\/$/, '');
  const bahamutWebBase = (config.bahamutWebBase || process.env.BAHAMUT_WEB_BASE || 'https://ani.gamer.com.tw').replace(/\/$/, '');

  function extractBahamutSearchCards(html = '') {
    const cards = [];
    const seen = new Set();

    // Pattern 1: Standard ani.gamer.com.tw search card <a href="animeRef.php?sn=12345" ...>...<p class="theme-name">Title</p>...</a>
    const cardRe = /<a[^>]+href=["'][^"']*?(animeRef|animeVideo)\.php\?sn=(\d+)["'][^>]*>([\s\S]*?)<\/a>/gi;
    let m;
    while ((m = cardRe.exec(html)) !== null) {
      const kind = m[1].toLowerCase();
      const sn = Number(m[2]);
      const inner = m[3] || '';
      if (!sn || seen.has(`${kind}:${sn}`)) continue;

      const nameMatch =
        /<p[^>]*class=["'][^"']*theme-name[^"']*["'][^>]*>([\s\S]*?)<\/p>/i.exec(inner) ||
        /<div[^>]*class=["'][^"']*theme-name[^"']*["'][^>]*>([\s\S]*?)<\/div>/i.exec(inner) ||
        /<h[2-5][^>]*>([\s\S]*?)<\/h[2-5]>/i.exec(inner) ||
        /alt=["']([^"']{2,120})["']/i.exec(inner);
      const rawTitle = stripHtmlTags(nameMatch ? nameMatch[1] : inner).replace(/\s+/g, ' ').trim();
      if (!rawTitle || rawTitle.length < 1 || /^\d+$/.test(rawTitle)) continue;

      seen.add(`${kind}:${sn}`);
      cards.push({
        sn,
        isRef: kind === 'animeref',
        animeTitle: rawTitle,
      });
    }
    return cards;
  }

  async function resolveBahamutVideoSnFromRef(animeRefSn) {
    const refUrl = `${bahamutWebBase}/animeRef.php?sn=${animeRefSn}`;
    const resp = await fetchWithTimeout(
      refUrl,
      {
        headers: {
          'User-Agent': DEFAULT_USER_AGENT,
          Referer: `${bahamutWebBase}/`,
          Accept: 'text/html,application/xhtml+xml,*/*;q=0.8',
        },
        redirect: 'follow',
      },
      9000
    );
    const finalUrlMatch = /animeVideo\.php\?sn=(\d+)/i.exec(resp.url || '');
    if (finalUrlMatch) return Number(finalUrlMatch[1]);
    const html = await resp.text();
    const htmlMatch = /animeVideo\.php\?sn=(\d+)/i.exec(html) || /var\s+sn\s*=\s*['"]?(\d+)/i.exec(html);
    if (htmlMatch) return Number(htmlMatch[1]);
    return null;
  }

  async function getBahamutAnimeEpisodes(snInput, { isRef = false } = {}) {
    const numSn = Number(snInput);
    if (!Number.isFinite(numSn) || numSn <= 0) return null;

    const cacheKey = `gamer:anime:${isRef ? 'ref' : 'vid'}:${numSn}`;
    const cached = store.getCache(cacheKey);
    if (cached && Array.isArray(cached.episodes) && cached.episodes.length > 0) return cached;

    let videoSn = numSn;
    if (isRef) {
      const resolved = await resolveBahamutVideoSnFromRef(numSn);
      if (resolved) videoSn = resolved;
    }

    // 1. Primary: Official Bahamut mobile app JSON API (verified via RSSHub gamer/ani/anime.ts)
    try {
      const resp = await fetchWithTimeout(
        `${bahamutApiBase}/mobile_app/anime/v3/video.php?sn=${videoSn}`,
        {
          headers: {
            'User-Agent': BAHAMUT_MOBILE_UA,
            Accept: 'application/json',
          },
        },
        9000
      );
      if (resp.ok) {
        const json = /** @type {any} */ (await resp.json().catch(() => null));
        const anime = json?.data?.anime;
        if (anime && !json?.error) {
          const cleanTitle = String(anime.title || '').replace(/\[\d+\]$/g, '').trim();
          const rawVols = anime.volumes;
          let list = [];
          if (Array.isArray(rawVols)) {
            list = Array.isArray(rawVols[0]) ? rawVols[0] : rawVols;
          } else if (rawVols && typeof rawVols === 'object') {
            list = rawVols['0'] || rawVols[0] || Object.values(rawVols).find((v) => Array.isArray(v) && v.length > 0) || [];
          }
          const episodes = (list || [])
            .filter((item) => item && item.video_sn)
            .map((item, idx) => {
              const vol = String(item.volume ?? idx + 1).trim();
              return {
                provider: 'gamer',
                sn: Number(item.video_sn),
                episodeId: Number(item.video_sn),
                number: extractEpisodeNumber(vol, idx + 1),
                title: vol,
                episodeTitle: /^\d+(?:\.\d+)?$/.test(vol) ? `第 ${vol} 话` : vol,
              };
            });

          if (episodes.length > 0) {
            const out = {
              provider: 'gamer',
              animeId: videoSn,
              animeSn: Number(anime.anime_sn || videoSn),
              videoSn,
              animeTitle: cleanTitle || `巴哈姆特动画 #${videoSn}`,
              episodes,
            };
            store.setCache(cacheKey, out, 6 * 60 * 60 * 1000);
            store.setCache(`gamer:anime:vid:${videoSn}`, out, 6 * 60 * 60 * 1000);
            return out;
          }
        }
      }
    } catch {
      // fall through to web HTML fallback
    }

    // 2. Fallback: Parse episode links directly from ani.gamer.com.tw/animeVideo.php?sn=...
    const webResp = await fetchWithTimeout(
      `${bahamutWebBase}/animeVideo.php?sn=${videoSn}`,
      {
        headers: {
          'User-Agent': DEFAULT_USER_AGENT,
          Referer: `${bahamutWebBase}/`,
          Accept: 'text/html,application/xhtml+xml,*/*;q=0.8',
        },
      },
      9000
    );
    if (!webResp.ok) {
      throw new Error(`巴哈姆特页面返回 HTTP ${webResp.status}`);
    }
    const html = await webResp.text();
    const titleMatch =
      /<div[^>]*class=["'][^"']*anime_name[^"']*["'][^>]*>[\s\S]*?<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(html) ||
      /<title>([\s\S]*?)<\/title>/i.exec(html);
    const animeTitle = stripHtmlTags(titleMatch ? titleMatch[1] : '')
      .replace(/\s*-\s*巴哈姆特動畫瘋.*$/i, '')
      .replace(/\[\d+\]\s*$/g, '')
      .trim();

    const episodes = [];
    const seenEp = new Set();
    const epRe = /<a[^>]+href=["'](?:\?sn=|animeVideo\.php\?sn=)(\d+)["'][^>]*>([\s\S]*?)<\/a>/gi;
    let em;
    while ((em = epRe.exec(html)) !== null) {
      const epSn = Number(em[1]);
      const label = stripHtmlTags(em[2]).trim();
      if (!epSn || !label || seenEp.has(epSn) || label.length > 24) continue;
      seenEp.add(epSn);
      episodes.push({
        provider: 'gamer',
        sn: epSn,
        episodeId: epSn,
        number: extractEpisodeNumber(label, episodes.length + 1),
        title: label,
        episodeTitle: /^\d+(?:\.\d+)?$/.test(label) ? `第 ${label} 话` : label,
      });
    }
    if (episodes.length === 0) {
      episodes.push({
        provider: 'gamer',
        sn: videoSn,
        episodeId: videoSn,
        number: 1,
        title: '1',
        episodeTitle: '第 1 话',
      });
    }

    const out = {
      provider: 'gamer',
      animeId: videoSn,
      videoSn,
      animeTitle: animeTitle || `巴哈姆特动画 #${videoSn}`,
      episodes,
    };
    store.setCache(cacheKey, out, 6 * 60 * 60 * 1000);
    return out;
  }

  async function searchBahamutAnime(keyword) {
    const q = String(keyword || '').trim();
    if (!q) return { animes: [] };

    const cacheKey = `gamer:search:${q.toLowerCase()}`;
    const cached = store.getCache(cacheKey);
    if (cached && Array.isArray(cached.animes) && cached.animes.length > 0) {
      return cached;
    }

    const tradQ = toTraditionalAnimeText(q);
    const queries = tradQ && tradQ !== q ? [tradQ, q] : [q];
    const rawHits = [];
    const searchErrors = [];

    for (const query of queries) {
      try {
        const resp = await fetchWithTimeout(
          `${bahamutWebBase}/search.php?keyword=${encodeURIComponent(query)}`,
          {
            headers: {
              'User-Agent': DEFAULT_USER_AGENT,
              Referer: `${bahamutWebBase}/`,
              Accept: 'text/html,application/xhtml+xml,*/*;q=0.8',
              'Accept-Language': 'zh-TW,zh;q=0.9,zh-CN;q=0.8',
            },
          },
          9000
        );
        if (!resp.ok) {
          searchErrors.push(`巴哈姆特搜索 HTTP ${resp.status}`);
          continue;
        }
        const html = await resp.text();
        const cards = extractBahamutSearchCards(html);
        for (const c of cards.slice(0, 6)) {
          const score = Math.max(
            titleSimilarity(q, c.animeTitle),
            titleSimilarity(tradQ, c.animeTitle)
          );
          rawHits.push({ ...c, score });
        }
      } catch (err) {
        searchErrors.push(err.message);
      }
      if (rawHits.length >= 4) break;
    }

    if (rawHits.length === 0 && searchErrors.length > 0) {
      throw new Error(searchErrors[0]);
    }

    const seen = new Set();
    const topHits = rawHits
      .filter((h) => {
        const key = `${h.isRef ? 'r' : 'v'}:${h.sn}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .sort((a, b) => b.score - a.score)
      .slice(0, 3);

    const animes = [];
    for (const h of topHits) {
      try {
        const full = await getBahamutAnimeEpisodes(h.sn, { isRef: h.isRef });
        if (full && full.episodes.length > 0) {
          animes.push(full);
        }
      } catch {
        // skip unavailable title
      }
    }

    const out = { animes };
    if (animes.length > 0) {
      store.setCache(cacheKey, out, 4 * 60 * 60 * 1000);
    }
    return out;
  }

  async function getBahamutCommentsBySn(videoSn) {
    const numSn = Number(videoSn);
    if (!Number.isFinite(numSn) || numSn <= 0) {
      throw new Error('无效的巴哈姆特视频 sn');
    }

    const cacheKey = `gamer:comment:${numSn}`;
    const cached = store.getCache(cacheKey);
    if (cached && cached.count > 0) return cached;

    const resp = await fetchWithTimeout(
      `${bahamutWebBase}/ajax/danmuGet.php`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded;charset=utf-8',
          Origin: bahamutWebBase,
          Referer: `${bahamutWebBase}/animeVideo.php?sn=${numSn}`,
          'User-Agent': DEFAULT_USER_AGENT,
          Accept: 'application/json, text/plain, */*',
        },
        body: `sn=${numSn}`,
      },
      10000
    );
    if (!resp.ok) {
      throw new Error(`巴哈姆特弹幕接口返回 HTTP ${resp.status}`);
    }
    const text = await resp.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      throw new Error('巴哈姆特弹幕接口返回了非 JSON 数据');
    }

    const comments = parseBahamutComments(Array.isArray(json) ? json : []);
    const out = {
      sn: numSn,
      episodeId: numSn,
      count: comments.length,
      comments,
      source: 'gamer',
    };
    if (comments.length > 0) {
      store.setCache(cacheKey, out, 6 * 60 * 60 * 1000);
    }
    return out;
  }

  async function tryAutoMatchBahamut({ title, titleCn, epNum, displayTitle }) {
    const keywords = extractBestKeywords({ title, titleCn });
    if (keywords.length > 0) {
      const stripped = stripSeasonSuffix(keywords[0]);
      if (stripped && !keywords.includes(stripped)) keywords.push(stripped);
    }

    let lastSearchError = null;
    for (const kw of keywords) {
      let res;
      try {
        res = await searchBahamutAnime(kw);
      } catch (err) {
        lastSearchError = err;
        continue;
      }
      const tradDisplay = toTraditionalAnimeText(displayTitle);
      const tradKw = toTraditionalAnimeText(kw);
      const candidates = [];
      for (const season of res.animes || []) {
        const score = Math.max(
          titleSimilarity(displayTitle, season.animeTitle),
          titleSimilarity(tradDisplay, season.animeTitle),
          titleSimilarity(title || '', season.animeTitle),
          titleSimilarity(kw, season.animeTitle),
          titleSimilarity(tradKw, season.animeTitle)
        );
        const picked = pickEpisodeByNumber(season.episodes || [], epNum, (e) => e.title);
        if (picked?.sn) {
          candidates.push({
            score,
            sn: picked.sn,
            animeTitle: season.animeTitle,
            episodeTitle: picked.episodeTitle,
          });
        }
      }
      if (candidates.length > 0) {
        candidates.sort((a, b) => b.score - a.score);
        const viable = candidates.filter((c) => c.score >= 0.2).slice(0, 3);
        for (const best of viable) {
          try {
            const loaded = await getBahamutCommentsBySn(best.sn);
            if (loaded.count > 0) {
              return {
                matched: true,
                mode: 'auto-gamer',
                episodeId: best.sn,
                sn: best.sn,
                animeTitle: best.animeTitle,
                episodeTitle: best.episodeTitle,
                offsetSec: 0,
                count: loaded.count,
                comments: loaded.comments,
                source: 'gamer',
              };
            }
          } catch (err) {
            lastSearchError = err;
          }
        }
      }
    }
    if (lastSearchError) throw lastSearchError;
    return null;
  }

  return {
    getAnimeEpisodes: getBahamutAnimeEpisodes,
    search: searchBahamutAnime,
    getCommentsBySn: getBahamutCommentsBySn,
    tryAutoMatch: tryAutoMatchBahamut,
  };
}
