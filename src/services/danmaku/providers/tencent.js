import { DEFAULT_USER_AGENT, fetchWithTimeout } from '../../../utils/http.js';
import { extractBestKeywords, extractEpisodeNumber, stripSeasonSuffix, titleSimilarity } from '../../../utils/text.js';
import {
  decodeXmlEntities,
  mapWithConcurrency,
  normalizeHexColor,
  pickEpisodeByNumber,
  stripHtmlTags,
} from '../common.js';

const TENCENT_ID_RE = /^[A-Za-z0-9_=-]{1,128}$/;

/**
 * Parses Tencent Video (`dm.video.qq.com/barrage/segment/...`) barrage_list JSON rows:
 * time_offset (ms), content, content_style (JSON string or object: position 2=top, 3=bottom, color/gradient_colors).
 */
export function parseTencentComments(rows = []) {
  if (!Array.isArray(rows)) return [];
  const list = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (!row || row.time_offset === undefined || row.time_offset === null) continue;
    const text = String(row.content || '').trim();
    const offsetMs = Number(row.time_offset);
    if (!text || !Number.isFinite(offsetMs) || offsetMs < 0) continue;

    let style = null;
    if (row.content_style && typeof row.content_style === 'object') {
      style = row.content_style;
    } else if (typeof row.content_style === 'string' && row.content_style.trim()) {
      try {
        style = JSON.parse(row.content_style);
      } catch {
        style = null;
      }
    }

    const pos = Number(style?.position || 0);
    const mode = pos === 2 ? 'top' : pos === 3 ? 'bottom' : 'scroll';
    const rawColor =
      Array.isArray(style?.gradient_colors) && style.gradient_colors.length > 0
        ? style.gradient_colors[0]
        : style?.color;
    const color = normalizeHexColor(rawColor, '#ffffff');

    list.push({
      id: `tencent-${row.id || i}-${offsetMs}`,
      time: offsetMs / 1000,
      mode,
      color,
      text,
      source: 'tencent',
      originPlatform: 'tencent',
    });
  }
  return list.sort((a, b) => a.time - b.time);
}

export function createTencentProvider({ config, store }) {
  const tencentSearchBase = (
    config.tencentSearchBase ||
    'https://pbaccess.video.qq.com/trpc.videosearch.mobile_search.MultiTerminalSearch/MbSearch'
  ).replace(/\/$/, '');
  const tencentEpisodesBase = (
    config.tencentEpisodesBase ||
    'https://pbaccess.video.qq.com/trpc.universal_backend_service.page_server_rpc.PageServer/GetPageData'
  ).replace(/\/$/, '');
  const tencentDanmakuBase = (config.tencentDanmakuBase || 'https://dm.video.qq.com/barrage').replace(/\/$/, '');

  /**
   * @param {string} endpoint
   * @param {any} [body]
   * @returns {Promise<any>}
   */
  async function fetchTencentJson(endpoint, body = null) {
    const headers = {
      'User-Agent': DEFAULT_USER_AGENT,
      Origin: 'https://v.qq.com',
      Referer: 'https://v.qq.com/',
      Accept: 'application/json',
    };
    const init = { method: body ? 'POST' : 'GET', headers };
    if (body) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    const resp = await fetchWithTimeout(endpoint, init, 10000);
    if (!resp.ok) {
      throw new Error(`腾讯视频接口返回 HTTP ${resp.status}`);
    }
    return resp.json();
  }

  function extractTencentEpisodeItems(data) {
    const out = [];
    const tabs = [];
    let hasNext = false;
    const listDatas = Array.isArray(data?.data?.module_list_datas) ? data.data.module_list_datas : [];
    for (const list of listDatas) {
      for (const mod of Array.isArray(list?.module_datas) ? list.module_datas : []) {
        const params = mod?.module_params || {};
        if (params.has_next === true || String(params.has_next) === 'true') {
          hasNext = true;
        }
        if (typeof params.tabs === 'string' && params.tabs.trim()) {
          try {
            const parsedTabs = JSON.parse(params.tabs);
            if (Array.isArray(parsedTabs)) {
              for (const tab of parsedTabs) {
                const pc = String(tab?.page_context || '').trim();
                if (!pc) continue;
                const q = new URLSearchParams(pc);
                const ch = q.get('chapter_name') || '';
                if (!ch || ch === '正片') tabs.push(pc);
              }
            }
          } catch {
            // ignore malformed tab json
          }
        }
        const itemDatas = Array.isArray(mod?.item_data_lists?.item_datas) ? mod.item_data_lists.item_datas : [];
        for (const item of itemDatas) {
          const v = item?.item_params || {};
          const vid = String(v.vid || '').trim();
          if (!TENCENT_ID_RE.test(vid) || String(v.is_trailer) === '1') continue;
          const rawTitle = String(v.union_title || v.title || '').trim();
          const numStr = String(v.episode_on_chapter || '').trim();
          const num = numStr && Number.isFinite(Number(numStr)) ? Number(numStr) : extractEpisodeNumber(rawTitle, out.length + 1);
          const epTitle = rawTitle
            ? /^\d+(?:\.\d+)?$/.test(rawTitle)
              ? `第 ${rawTitle} 话`
              : rawTitle
            : `第 ${num} 话`;
          out.push({
            provider: 'tencent',
            vid,
            episodeId: vid,
            number: num,
            title: rawTitle || String(num),
            episodeTitle: epTitle,
          });
        }
      }
    }
    return { items: out, tabs, hasNext };
  }

  async function fetchTencentEpisodePage(cid, pageContext) {
    const sep = tencentEpisodesBase.includes('?') ? '&' : '?';
    const url = `${tencentEpisodesBase}${sep}video_appid=3000010&vversion_name=8.2.96&vversion_platform=2`;
    const data = await fetchTencentJson(url, {
      has_cache: 1,
      page_params: {
        req_from: 'web_vsite',
        page_id: 'vsite_episode_list',
        page_type: 'detail_operation',
        id_type: '1',
        page_size: '',
        cid: String(cid),
        vid: '',
        lid: '',
        page_num: '',
        page_context: pageContext,
        detail_page_type: '1',
      },
    });
    if (data?.ret !== 0 || !data?.data) {
      throw new Error('腾讯视频剧集接口返回异常');
    }
    return data;
  }

  async function getTencentAnimeEpisodes(cid, animeTitleHint = '') {
    const cleanCid = String(cid || '').trim();
    if (!TENCENT_ID_RE.test(cleanCid)) return null;

    const cacheKey = `tencent:anime:${cleanCid}`;
    const cached = store.getCache(cacheKey);
    if (cached && Array.isArray(cached.episodes) && cached.episodes.length > 0) {
      if (animeTitleHint && (!cached.animeTitle || cached.animeTitle.startsWith('腾讯视频 #'))) {
        return { ...cached, animeTitle: animeTitleHint };
      }
      return cached;
    }

    const firstData = await fetchTencentEpisodePage(
      cleanCid,
      `cid=${cleanCid}&detail_page_type=1&req_from=web_vsite&req_from_second_type=&req_type=0`
    );
    const { items: initial, tabs } = extractTencentEpisodeItems(firstData);

    const episodes = [];
    const seen = new Set();
    const appendItems = (list) => {
      for (const item of list || []) {
        if (!seen.has(item.vid)) {
          seen.add(item.vid);
          episodes.push(item);
        }
      }
    };

    if (tabs.length > 0) {
      const limitedTabs = tabs.slice(0, 16);
      const tabResults = await mapWithConcurrency(limitedTabs, 4, async (pc) => {
        try {
          const pageData = await fetchTencentEpisodePage(cleanCid, pc);
          return extractTencentEpisodeItems(pageData).items;
        } catch {
          return [];
        }
      });
      for (const list of tabResults) appendItems(list);
    }

    if (episodes.length === 0) {
      const cachedChapters = store.getCache(`tencent:chapters:${cleanCid}`);
      if (Array.isArray(cachedChapters) && cachedChapters.length > 0) {
        const chapters = cachedChapters.includes('正片') ? ['正片'] : [...new Set(cachedChapters)].slice(0, 6);
        for (const ch of chapters) {
          for (let page = 0; page < 5; page++) {
            const pc = new URLSearchParams({
              lid: '',
              cid: cleanCid,
              page_num: String(page),
              page_size: '30',
              id_type: '1',
              req_type: '6',
              req_from: 'web_vsite',
              req_from_second_type: '',
              detail_page_type: '1',
              year: '',
              tab_type: '4',
              chapter_name: ch,
              is_nocopyright: 'false',
            }).toString();
            try {
              const pageData = await fetchTencentEpisodePage(cleanCid, pc);
              const { items, hasNext } = extractTencentEpisodeItems(pageData);
              const prevCount = episodes.length;
              appendItems(items);
              if (!hasNext || episodes.length === prevCount) break;
            } catch {
              break;
            }
          }
        }
      }
    }

    if (episodes.length === 0) {
      appendItems(initial);
    }
    if (episodes.length === 0) return null;

    const out = {
      provider: 'tencent',
      animeId: cleanCid,
      cid: cleanCid,
      animeTitle: String(animeTitleHint || '').trim() || `腾讯视频 #${cleanCid}`,
      episodes,
    };
    store.setCache(cacheKey, out, 6 * 60 * 60 * 1000);
    return out;
  }

  async function searchTencentAnime(keyword) {
    const q = String(keyword || '').trim();
    if (!q) return { animes: [] };

    const cacheKey = `tencent:search:${q.toLowerCase()}`;
    const cached = store.getCache(cacheKey);
    if (cached && Array.isArray(cached.animes) && cached.animes.length > 0) {
      return cached;
    }

    const sep = tencentSearchBase.includes('?') ? '&' : '?';
    const data = await fetchTencentJson(`${tencentSearchBase}${sep}vplatform=2`, {
      version: '25071701',
      clientType: 1,
      filterValue: '',
      uuid: '0379274D-05A0-4EB6-A89C-878C9A460426',
      query: q,
      retry: 0,
      pagenum: 0,
      isPrefetch: true,
      pagesize: 30,
      queryFrom: 0,
      searchDatakey: '',
      transInfo: '',
      isneedQc: true,
      preQid: '',
      adClientInfo: '',
      extraInfo: {
        multi_terminal_pc: '1',
        themeType: '1',
        sugRelatedIds: '{}',
        appVersion: '',
      },
    });
    if (data?.ret !== 0 || !data?.data) {
      throw new Error('腾讯视频搜索返回异常');
    }

    const boxes = Array.isArray(data.data.areaBoxList) ? data.data.areaBoxList : [];
    let items = [];
    for (const box of boxes) {
      if (box?.boxId === 'MainNeed' && Array.isArray(box.itemList)) {
        items = [...box.itemList];
        break;
      }
    }
    if (items.length === 0 && Array.isArray(data.data.normalList?.itemList)) {
      items = [...data.data.normalList.itemList];
    }
    for (const box of boxes) {
      const titles = Array.isArray(box?.boxTitle?.boxTitles) ? box.boxTitle.boxTitles : [];
      if (titles.some((t) => String(t) === '相关影视')) {
        for (const item of Array.isArray(box.itemList) ? box.itemList : []) {
          const t = decodeXmlEntities(stripHtmlTags(item?.videoInfo?.title || ''));
          if (t.includes(q)) items.push(item);
        }
      }
    }

    const allowedKinds = new Set(['动漫', '电视剧', '电影', '纪录片', '综艺', '综艺节目']);
    const candidates = [];
    const seen = new Set();
    for (const item of items) {
      const v = item?.videoInfo || {};
      const cid = String(item?.doc?.id || '').trim();
      const title = decodeXmlEntities(stripHtmlTags(v.title || '')).trim();
      const kind = String(v.typeName || '').trim();
      if (
        !TENCENT_ID_RE.test(cid) ||
        !title ||
        seen.has(cid) ||
        Number(v.year || 0) === 0 ||
        String(v.subTitle || '') === '全网搜' ||
        Number(v.playFlag || 0) === 2 ||
        !allowedKinds.has(kind)
      ) {
        continue;
      }
      const sites = [
        ...(Array.isArray(v.playSites) ? v.playSites : []),
        ...(Array.isArray(v.episodeSites) ? v.episodeSites : []),
      ];
      let allowed = sites.length === 0;
      const chapters = [];
      for (const site of sites) {
        if (site?.enName === 'qq') {
          allowed = true;
          for (const ch of Array.isArray(site?.chapterInfo?.chapters) ? site.chapterInfo.chapters : []) {
            if (ch?.title) chapters.push(String(ch.title));
          }
        }
      }
      if (!allowed) continue;
      seen.add(cid);
      if (chapters.length > 0) {
        store.setCache(`tencent:chapters:${cid}`, chapters, 2 * 60 * 60 * 1000);
      }
      const sim = titleSimilarity(q, title);
      candidates.push({
        cid,
        animeTitle: title,
        kind,
        score: sim + (kind === '动漫' ? 0.08 : 0),
      });
    }

    candidates.sort((a, b) => b.score - a.score);
    const animes = [];
    for (const cand of candidates.slice(0, 3)) {
      try {
        const full = await getTencentAnimeEpisodes(cand.cid, cand.animeTitle);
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

  async function getTencentCommentsByVid(vid) {
    const cleanVid = String(vid || '').trim();
    if (!TENCENT_ID_RE.test(cleanVid)) {
      throw new Error('无效的腾讯视频 vid');
    }

    const cacheKey = `tencent:comment:${cleanVid}`;
    const cached = store.getCache(cacheKey);
    if (cached && cached.count > 0) return cached;

    const indexData = await fetchTencentJson(`${tencentDanmakuBase}/base/${encodeURIComponent(cleanVid)}`);
    const segIndex = indexData?.segment_index;
    if (!segIndex || typeof segIndex !== 'object') {
      return { vid: cleanVid, episodeId: cleanVid, count: 0, comments: [], source: 'tencent' };
    }

    const segs = [];
    const seenSeg = new Set();
    for (const raw of Object.values(segIndex)) {
      const name = String(raw?.segment_name || '').trim();
      if (!name || name.includes('..') || /[?#:\\]/.test(name)) continue;
      if (!name.split('/').every((part) => TENCENT_ID_RE.test(part))) continue;
      if (seenSeg.has(name)) continue;
      seenSeg.add(name);
      segs.push({ name, start: Number(raw?.segment_start || 0) });
    }
    segs.sort((a, b) => a.start - b.start);
    const cappedSegs = segs.slice(0, 120);

    let failedCount = 0;
    const chunks = await mapWithConcurrency(cappedSegs, 6, async (seg) => {
      try {
        const segData = await fetchTencentJson(
          `${tencentDanmakuBase}/segment/${encodeURIComponent(cleanVid)}/${seg.name}`
        );
        return parseTencentComments(segData?.barrage_list || []);
      } catch {
        failedCount++;
        return [];
      }
    });

    const comments = [];
    const seenKey = new Set();
    for (const arr of chunks) {
      for (const c of arr) {
        const k = `${c.id}:${c.time}:${c.text}`;
        if (!seenKey.has(k)) {
          seenKey.add(k);
          comments.push(c);
        }
      }
    }
    comments.sort((a, b) => a.time - b.time);

    if (comments.length === 0 && cappedSegs.length > 0 && failedCount === cappedSegs.length) {
      throw new Error('腾讯视频弹幕分段请求全部失败');
    }

    const out = {
      vid: cleanVid,
      episodeId: cleanVid,
      count: comments.length,
      comments,
      source: 'tencent',
    };
    if (comments.length > 0) {
      store.setCache(cacheKey, out, 6 * 60 * 60 * 1000);
    }
    return out;
  }

  async function tryAutoMatchTencent({ title, titleCn, epNum, displayTitle }) {
    const keywords = extractBestKeywords({ title, titleCn });
    if (keywords.length > 0) {
      const stripped = stripSeasonSuffix(keywords[0]);
      if (stripped && !keywords.includes(stripped)) keywords.push(stripped);
    }

    let lastErr = null;
    for (const kw of keywords) {
      let res;
      try {
        res = await searchTencentAnime(kw);
      } catch (err) {
        lastErr = err;
        continue;
      }
      const candidates = [];
      for (const season of res.animes || []) {
        const score = Math.max(
          titleSimilarity(displayTitle, season.animeTitle),
          titleSimilarity(title || '', season.animeTitle),
          titleSimilarity(kw, season.animeTitle)
        );
        const picked = pickEpisodeByNumber(season.episodes || [], epNum, (e) => e.title);
        if (picked?.vid) {
          candidates.push({
            score,
            vid: picked.vid,
            animeTitle: season.animeTitle,
            episodeTitle: picked.episodeTitle,
          });
        }
      }
      if (candidates.length > 0) {
        candidates.sort((a, b) => b.score - a.score);
        const viable = candidates.filter((c) => c.score >= 0.28).slice(0, 3);
        for (const best of viable) {
          try {
            const loaded = await getTencentCommentsByVid(best.vid);
            if (loaded.count > 0) {
              return {
                matched: true,
                mode: 'auto-tencent',
                episodeId: best.vid,
                vid: best.vid,
                animeTitle: best.animeTitle,
                episodeTitle: best.episodeTitle,
                offsetSec: 0,
                count: loaded.count,
                comments: loaded.comments,
                source: 'tencent',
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
    getAnimeEpisodes: getTencentAnimeEpisodes,
    search: searchTencentAnime,
    getCommentsByVid: getTencentCommentsByVid,
    tryAutoMatch: tryAutoMatchTencent,
  };
}
