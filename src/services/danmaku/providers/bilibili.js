import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { DEFAULT_USER_AGENT, fetchWithTimeout } from '../../../utils/http.js';
import { extractBestKeywords, extractEpisodeNumber, stripSeasonSuffix, titleSimilarity } from '../../../utils/text.js';
import {
  decodeXmlEntities,
  intColorToHex,
  mapDanmakuMode,
  pickEpisodeByNumber,
  readPbVarint,
  skipPbField,
  stripHtmlTags,
} from '../common.js';

/**
 * Parses standard Bilibili / Dandanplay XML danmaku files:
 * <d p="time,mode,size,color,timestamp,pool,uid,dmid">text</d>
 */
export function parseBilibiliXml(xmlText = '', sourceTag = 'bilibili') {
  const list = [];
  const regex = /<d\s+p="([^"]+)"[^>]*>([\s\S]*?)<\/d>/gi;
  let m;
  while ((m = regex.exec(xmlText)) !== null) {
    const parts = m[1].split(',');
    const time = Number(parts[0] || 0);
    const mode = mapDanmakuMode(parts[1] || 1);
    const color = intColorToHex(parts[3] ?? 16777215);
    const text = decodeXmlEntities(m[2]).trim();
    if (!text || !Number.isFinite(time)) continue;
    list.push({
      id: `${sourceTag}-${list.length}`,
      time,
      mode,
      color,
      text,
      source: sourceTag,
      originPlatform: sourceTag === 'bilibili' ? 'bilibili' : 'other',
    });
  }
  return list.sort((a, b) => a.time - b.time);
}

/**
 * Decompresses Bilibili XML danmaku response buffers (handles plain UTF-8 XML,
 * gzip, standard zlib deflate, and Bilibili's classic raw-deflate without header).
 */
export function decodeBilibiliXmlBuffer(buf) {
  if (!buf || buf.length === 0) return '';
  const head = buf.subarray(0, 64).toString('utf8').trimStart();
  if (head.startsWith('<?xml') || head.startsWith('<i>') || head.includes('<d p=')) {
    return buf.toString('utf8');
  }
  // gzip magic: 1f 8b
  if (buf[0] === 0x1f && buf[1] === 0x8b) {
    try {
      return zlib.gunzipSync(buf).toString('utf8');
    } catch {
      // fall through
    }
  }
  // zlib deflate
  try {
    return zlib.inflateSync(buf).toString('utf8');
  } catch {
    // Bilibili list.so / comment.bilibili.com frequently returns raw deflate!
    try {
      return zlib.inflateRawSync(buf).toString('utf8');
    } catch {
      return buf.toString('utf8');
    }
  }
}

/**
 * Official Bilibili WBI mixin permutation table (bilibili-API-collect/docs/misc/sign/wbi.md).
 * Mandatory on Bilibili Web search endpoints since May 2025.
 */
export const MIXIN_KEY_ENC_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35,
  27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13,
  37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4,
  22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52,
];

export function getBilibiliMixinKey(imgKey = '', subKey = '') {
  const raw = `${imgKey}${subKey}`;
  let out = '';
  for (let i = 0; i < 32; i++) {
    const idx = MIXIN_KEY_ENC_TAB[i];
    if (idx < raw.length) out += raw[idx];
  }
  return out;
}

/**
 * Signs Bilibili Web API query parameters with WBI (`wts` + MD5 `w_rid`).
 */
export function signBilibiliWbiParams(params = {}, imgKey = '', subKey = '', wtsOverride = null) {
  const mixinKey = getBilibiliMixinKey(imgKey, subKey);
  const wts = wtsOverride !== null && wtsOverride !== undefined ? Math.floor(Number(wtsOverride)) : Math.floor(Date.now() / 1000);
  const fullParams = { ...params, wts };
  const chrFilter = /[!'()*]/g;
  const query = Object.keys(fullParams)
    .filter((k) => fullParams[k] !== undefined && fullParams[k] !== null)
    .sort()
    .map((key) => {
      const val = String(fullParams[key]).replace(chrFilter, '');
      return `${encodeURIComponent(key)}=${encodeURIComponent(val)}`;
    })
    .join('&');
  const wRid = crypto.createHash('md5').update(`${query}${mixinKey}`, 'utf8').digest('hex');
  return `${query}&w_rid=${wRid}`;
}

function decodeDanmakuElem(slice) {
  let pos = 0;
  let idStr = '';
  let idNum = '';
  let progressMs = 0;
  let modeCode = 1;
  let colorNum = 16777215;
  let content = '';

  while (pos < slice.length) {
    const tagRes = readPbVarint(slice, pos);
    pos = tagRes.next;
    const tag = Number(tagRes.value);
    const fieldNum = tag >>> 3;
    const wireType = tag & 0x07;

    if (wireType === 0) {
      const v = readPbVarint(slice, pos);
      pos = v.next;
      if (fieldNum === 1) idNum = v.value.toString();
      else if (fieldNum === 2) progressMs = Number(v.value);
      else if (fieldNum === 3) modeCode = Number(v.value);
      else if (fieldNum === 5) colorNum = Number(v.value);
    } else if (wireType === 2) {
      const lenRes = readPbVarint(slice, pos);
      const len = Number(lenRes.value);
      const start = lenRes.next;
      const end = Math.min(slice.length, start + Math.max(0, len));
      pos = end;
      if (fieldNum === 7) content = slice.subarray(start, end).toString('utf8');
      else if (fieldNum === 12) idStr = slice.subarray(start, end).toString('utf8');
    } else {
      pos = skipPbField(slice, pos, wireType);
    }
  }

  const text = content.trim();
  if (!text) return null;
  const time = Number.isFinite(progressMs) && progressMs >= 0 ? progressMs / 1000 : 0;
  return {
    id: idStr || idNum || `bili-pb-${progressMs}`,
    time,
    mode: mapDanmakuMode(modeCode),
    color: intColorToHex(colorNum),
    text,
    source: 'bilibili',
    originPlatform: 'bilibili',
  };
}

/**
 * Zero-dependency Protobuf decoder for Bilibili `DmSegMobileReply` (`x/v2/dm/web/seg.so`):
 * message DmSegMobileReply { repeated DanmakuElem elems = 1; }
 */
export function parseBilibiliProtobufSeg(buf) {
  if (!buf || buf.length === 0) return [];
  const data = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  // Guard against JSON error replies returned on HTTP 200
  if (data[0] === 0x7b /* '{' */) return [];

  const list = [];
  let pos = 0;
  while (pos < data.length) {
    const tagRes = readPbVarint(data, pos);
    pos = tagRes.next;
    const tag = Number(tagRes.value);
    const fieldNum = tag >>> 3;
    const wireType = tag & 0x07;

    if (fieldNum === 1 && wireType === 2) {
      const lenRes = readPbVarint(data, pos);
      const len = Number(lenRes.value);
      const start = lenRes.next;
      const end = Math.min(data.length, start + Math.max(0, len));
      pos = end;
      if (end > start) {
        const elem = decodeDanmakuElem(data.subarray(start, end));
        if (elem) list.push(elem);
      }
    } else {
      pos = skipPbField(data, pos, wireType);
    }
  }
  return list.sort((a, b) => a.time - b.time);
}

function parseSetCookieHeaders(resp, jar) {
  const rawList =
    typeof resp.headers?.getSetCookie === 'function'
      ? resp.headers.getSetCookie()
      : resp.headers?.get('set-cookie')
        ? [resp.headers.get('set-cookie')]
        : [];
  for (const line of rawList) {
    if (!line) continue;
    const firstPair = String(line).split(';')[0].trim();
    const eq = firstPair.indexOf('=');
    if (eq > 0) {
      const k = firstPair.slice(0, eq).trim();
      const v = firstPair.slice(eq + 1).trim();
      if (k && v) jar.set(k, v);
    }
  }
}

export function createBilibiliProvider({ config, store }) {
  const biliApiBase = (config.bilibiliApiBase || process.env.BILIBILI_API_BASE || 'https://api.bilibili.com').replace(/\/$/, '');
  const biliCommentBase = (config.bilibiliCommentBase || process.env.BILIBILI_COMMENT_BASE || 'https://comment.bilibili.com').replace(/\/$/, '');
  const biliWebBase = (config.bilibiliWebBase || 'https://www.bilibili.com').replace(/\/$/, '');

  let cachedBuvidCookie = '';
  let cachedBuvidExpires = 0;
  let cachedWbiKeys = null;
  let cachedWbiExpires = 0;

  async function ensureBilibiliCookie(forceRefresh = false) {
    if (!forceRefresh && cachedBuvidCookie && Date.now() < cachedBuvidExpires) {
      return cachedBuvidCookie;
    }
    const jar = new Map();

    // 1. Visit bilibili homepage to harvest full anonymous session cookies (buvid3, b_nut, _uuid)
    // Required by Bilibili search anti-risk-control since 2022/2025 to avoid -412!
    try {
      const homeResp = await fetchWithTimeout(
        `${biliWebBase}/`,
        {
          headers: {
            'User-Agent': DEFAULT_USER_AGENT,
            Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
          },
        },
        6000
      );
      parseSetCookieHeaders(homeResp, jar);
    } catch {
      // ignore if homepage is unreachable in isolated mocks
    }

    // 2. Also query finger/spi for official buvid3 & buvid4 tokens
    try {
      const spiResp = await fetchWithTimeout(
        `${biliApiBase}/x/frontend/finger/spi`,
        {
          headers: {
            'User-Agent': DEFAULT_USER_AGENT,
            Referer: `${biliWebBase}/`,
            Accept: 'application/json',
          },
        },
        6000
      );
      parseSetCookieHeaders(spiResp, jar);
      if (spiResp.ok) {
        const spi = /** @type {any} */ (await spiResp.json().catch(() => null));
        if (spi?.data?.b_3) jar.set('buvid3', spi.data.b_3);
        if (spi?.data?.b_4) jar.set('buvid4', spi.data.b_4);
      }
    } catch {
      // fallback below
    }

    if (!jar.has('buvid3')) {
      const randHex = crypto.randomBytes(16).toString('hex').toUpperCase();
      jar.set('buvid3', `${randHex}infoc`);
    }
    if (!jar.has('b_nut')) {
      jar.set('b_nut', String(Math.floor(Date.now() / 1000)));
    }

    cachedBuvidCookie = [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
    cachedBuvidExpires = Date.now() + 4 * 60 * 60 * 1000;
    return cachedBuvidCookie;
  }

  async function getBilibiliWbiKeys(forceRefresh = false) {
    if (!forceRefresh && cachedWbiKeys && Date.now() < cachedWbiExpires) {
      return cachedWbiKeys;
    }
    const cookie = await ensureBilibiliCookie(forceRefresh);
    const resp = await fetchWithTimeout(
      `${biliApiBase}/x/web-interface/nav`,
      {
        headers: {
          'User-Agent': DEFAULT_USER_AGENT,
          Referer: `${biliWebBase}/`,
          Origin: biliWebBase,
          Accept: 'application/json',
          Cookie: cookie,
        },
      },
      7000
    );
    if (!resp.ok) {
      throw new Error(`获取 B站 WBI 密钥失败 (HTTP ${resp.status})`);
    }
    const data = /** @type {any} */ (await resp.json());
    // /nav returns code=-101 when unauthenticated, while STILL providing valid data.wbi_img keys!
    const imgUrl = data?.data?.wbi_img?.img_url || '';
    const subUrl = data?.data?.wbi_img?.sub_url || '';
    const extractStem = (u) => {
      const base = String(u || '').split('/').pop() || '';
      const dot = base.indexOf('.');
      return dot > 0 ? base.slice(0, dot) : base;
    };
    const imgKey = extractStem(imgUrl);
    const subKey = extractStem(subUrl);
    if (!imgKey || !subKey) {
      throw new Error('B站 /nav 未返回有效 WBI img_key / sub_key');
    }
    cachedWbiKeys = { imgKey, subKey };
    cachedWbiExpires = Date.now() + 6 * 60 * 60 * 1000;
    return cachedWbiKeys;
  }

  /**
   * @param {string} url
   * @param {{ needCookie?: boolean, forceRefreshCookie?: boolean }} [opts]
   * @returns {Promise<any>}
   */
  async function fetchBilibiliJson(url, { needCookie = false, forceRefreshCookie = false } = {}) {
    const headers = {
      'User-Agent': DEFAULT_USER_AGENT,
      Referer: `${biliWebBase}/`,
      Origin: biliWebBase,
      Accept: 'application/json',
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    };
    if (needCookie) {
      headers.Cookie = await ensureBilibiliCookie(forceRefreshCookie);
    }
    const resp = await fetchWithTimeout(url, { headers }, 9000);
    if (!resp.ok) {
      /** @type {any} */
      const err = new Error(`B站接口返回 HTTP ${resp.status}`);
      err.httpStatus = resp.status;
      throw err;
    }
    const data = /** @type {any} */ (await resp.json());
    if (data && data.code !== undefined && data.code !== 0) {
      /** @type {any} */
      const err = new Error(data.message || `B站接口错误码 ${data.code}`);
      err.biliCode = Number(data.code);
      throw err;
    }
    if (data?.data?.v_voucher) {
      /** @type {any} */
      const err = new Error('B站触发风控校验 (v_voucher / -352)');
      err.biliCode = -352;
      throw err;
    }
    return data;
  }

  async function fetchBilibiliWbiJson(apiPath, params = {}) {
    const runOnce = async (forceRefresh) => {
      const keys = await getBilibiliWbiKeys(forceRefresh);
      const signedQs = signBilibiliWbiParams(params, keys.imgKey, keys.subKey);
      return fetchBilibiliJson(`${biliApiBase}${apiPath}?${signedQs}`, {
        needCookie: true,
        forceRefreshCookie: forceRefresh,
      });
    };

    try {
      return await runOnce(false);
    } catch (err) {
      if (err.httpStatus === 412 || err.biliCode === -412 || err.biliCode === -352) {
        // Refresh cookies + WBI keys once and retry
        return runOnce(true);
      }
      throw err;
    }
  }

  async function getBilibiliSeasonEpisodes(seasonId) {
    const ssId = Number(seasonId);
    if (!Number.isFinite(ssId) || ssId <= 0) return null;
    const cacheKey = `bili:season:${ssId}`;
    const cached = store.getCache(cacheKey);
    if (cached && Array.isArray(cached.episodes) && cached.episodes.length > 0) return cached;

    const data = await fetchBilibiliJson(`${biliApiBase}/pgc/view/web/season?season_id=${ssId}`);
    const res = data.result || {};
    const episodes = (res.episodes || [])
      .filter((e) => e && e.cid)
      .map((e, idx) => {
        const rawTitle = String(e.title || idx + 1).trim();
        const formattedTitle = /^\d+(?:\.\d+)?$/.test(rawTitle) ? `第 ${rawTitle} 话` : rawTitle;
        return {
          provider: 'bilibili',
          cid: Number(e.cid),
          epId: Number(e.id || 0),
          episodeId: Number(e.cid),
          badge: e.badge || '',
          number: extractEpisodeNumber(rawTitle, idx + 1),
          title: rawTitle,
          episodeTitle: [formattedTitle, e.long_title || ''].filter(Boolean).join(' · '),
        };
      });

    const out = {
      provider: 'bilibili',
      seasonId: ssId,
      animeId: ssId,
      animeTitle: res.title || res.season_title || '',
      episodes,
    };
    if (episodes.length > 0) {
      store.setCache(cacheKey, out, 6 * 60 * 60 * 1000);
    }
    return out;
  }

  async function searchBilibiliBangumi(keyword) {
    const q = String(keyword || '').trim();
    if (!q) return { animes: [] };

    const cacheKey = `bili:search:${q.toLowerCase()}`;
    const cached = store.getCache(cacheKey);
    // Critical fix: NEVER reuse empty cached search results (clears poisoned v1.4/v1.5 cache automatically!)
    if (cached && Array.isArray(cached.animes) && cached.animes.length > 0) {
      return cached;
    }

    const searchTypes = ['media_bangumi', 'media_ft'];
    const rawSeasons = [];
    const searchErrors = [];

    const pushItems = (list = []) => {
      for (const item of (list || []).slice(0, 6)) {
        if (!item?.season_id) continue;
        const cleanTitle = stripHtmlTags(item.title || '');
        rawSeasons.push({
          seasonId: Number(item.season_id),
          animeTitle: cleanTitle,
          score: titleSimilarity(q, cleanTitle),
        });
      }
    };

    // 1. Primary path: 2025/2026 mandatory WBI-signed type search
    let wbiAvailable = true;
    for (const sType of searchTypes) {
      try {
        const data = await fetchBilibiliWbiJson('/x/web-interface/wbi/search/type', {
          search_type: sType,
          keyword: q,
          page: 1,
        });
        pushItems(data?.data?.result || []);
      } catch (err) {
        if (/WBI 密钥|\/nav/.test(err.message)) {
          wbiAvailable = false;
          break;
        }
        searchErrors.push(err.message);
      }
      if (rawSeasons.length >= 4) break;
    }

    // 2. Fallback path A: WBI comprehensive search (/wbi/search/all/v2 returns bangumi + ft in one call)
    if (rawSeasons.length === 0 && wbiAvailable) {
      try {
        const allData = await fetchBilibiliWbiJson('/x/web-interface/wbi/search/all/v2', { keyword: q });
        const buckets = Array.isArray(allData?.data?.result) ? allData.data.result : [];
        for (const bucket of buckets) {
          if (bucket && (bucket.result_type === 'media_bangumi' || bucket.result_type === 'media_ft')) {
            pushItems(bucket.data || []);
          }
        }
      } catch (err) {
        searchErrors.push(err.message);
      }
    }

    // 3. Fallback path B: Legacy non-WBI endpoint (only if /nav was unavailable, e.g. legacy mirrors/mocks)
    if (rawSeasons.length === 0 && !wbiAvailable) {
      for (const sType of searchTypes) {
        try {
          const url = `${biliApiBase}/x/web-interface/search/type?search_type=${sType}&keyword=${encodeURIComponent(q)}&page=1`;
          const data = await fetchBilibiliJson(url, { needCookie: true });
          pushItems(data?.data?.result || []);
        } catch (err) {
          searchErrors.push(err.message);
        }
        if (rawSeasons.length >= 4) break;
      }
    }

    // Propagate real network / -412 / -352 failures instead of silently returning []
    if (rawSeasons.length === 0 && searchErrors.length > 0) {
      throw new Error(searchErrors[0]);
    }

    // Deduplicate and sort by similarity
    const seen = new Set();
    const topSeasons = rawSeasons
      .filter((s) => {
        if (seen.has(s.seasonId)) return false;
        seen.add(s.seasonId);
        return true;
      })
      .sort((a, b) => b.score - a.score)
      .slice(0, 4);

    const animes = [];
    for (const s of topSeasons) {
      try {
        const full = await getBilibiliSeasonEpisodes(s.seasonId);
        if (full && full.episodes.length > 0) {
          animes.push(full);
        }
      } catch {
        // skip inaccessible region season
      }
    }

    const out = { animes };
    // Never cache empty search results!
    if (animes.length > 0) {
      store.setCache(cacheKey, out, 4 * 60 * 60 * 1000);
    }
    return out;
  }

  async function fetchBilibiliProtobufComments(numCid) {
    const cookie = await ensureBilibiliCookie();
    let wbiKeys = null;
    try {
      wbiKeys = await getBilibiliWbiKeys();
    } catch {
      wbiKeys = null;
    }

    const allComments = [];
    const seenIds = new Set();
    const maxSegments = 5; // 5 × 6 min = 30 min (covers standard 24 min anime episodes completely)

    for (let segIdx = 1; segIdx <= maxSegments; segIdx++) {
      const segUrls = [];
      if (wbiKeys) {
        const qs = signBilibiliWbiParams(
          { type: 1, oid: numCid, segment_index: segIdx },
          wbiKeys.imgKey,
          wbiKeys.subKey
        );
        segUrls.push(`${biliApiBase}/x/v2/dm/wbi/web/seg.so?${qs}`);
      }
      segUrls.push(`${biliApiBase}/x/v2/dm/web/seg.so?type=1&oid=${numCid}&segment_index=${segIdx}`);

      let segParsed = null;
      for (const u of segUrls) {
        try {
          const resp = await fetchWithTimeout(
            u,
            {
              headers: {
                'User-Agent': DEFAULT_USER_AGENT,
                Referer: `${biliWebBase}/`,
                Cookie: cookie,
                Accept: 'application/octet-stream, */*',
              },
            },
            9000
          );
          if (!resp.ok) continue;
          const buf = Buffer.from(await resp.arrayBuffer());
          const decoded = parseBilibiliProtobufSeg(buf);
          segParsed = decoded;
          break;
        } catch {
          // try next seg URL
        }
      }

      if (!segParsed || segParsed.length === 0) {
        if (segIdx === 1) break;
        break;
      }

      for (const item of segParsed) {
        const dedupKey = `${item.id}:${item.time}:${item.text}`;
        if (!seenIds.has(dedupKey)) {
          seenIds.add(dedupKey);
          allComments.push(item);
        }
      }
    }

    return allComments.sort((a, b) => a.time - b.time);
  }

  async function getBilibiliCommentsByCid(cid) {
    const numCid = Number(cid);
    if (!Number.isFinite(numCid) || numCid <= 0) {
      throw new Error('无效的 B站弹幕 cid');
    }

    const cacheKey = `bili:comment:${numCid}`;
    const cached = store.getCache(cacheKey);
    if (cached && cached.count > 0) return cached;

    const xmlUrls = [
      `${biliCommentBase}/${numCid}.xml`,
      `${biliApiBase}/x/v1/dm/list.so?oid=${numCid}`,
    ];

    let lastErr = null;
    for (const targetUrl of xmlUrls) {
      try {
        const resp = await fetchWithTimeout(
          targetUrl,
          {
            headers: {
              'User-Agent': DEFAULT_USER_AGENT,
              Referer: `${biliWebBase}/`,
              Accept: 'application/xml, text/xml, */*',
            },
          },
          10000
        );
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const buf = Buffer.from(await resp.arrayBuffer());
        const xmlText = decodeBilibiliXmlBuffer(buf);
        const comments = parseBilibiliXml(xmlText, 'bilibili');
        if (comments.length > 0) {
          const out = {
            cid: numCid,
            episodeId: numCid,
            count: comments.length,
            comments,
            source: 'bilibili',
          };
          store.setCache(cacheKey, out, 6 * 60 * 60 * 1000);
          return out;
        }
      } catch (err) {
        lastErr = err;
      }
    }

    // Fallback: Bilibili Protobuf real-time danmaku (`x/v2/dm/web/seg.so` / WBI `seg.so`)
    try {
      const pbComments = await fetchBilibiliProtobufComments(numCid);
      if (pbComments.length > 0) {
        const out = {
          cid: numCid,
          episodeId: numCid,
          count: pbComments.length,
          comments: pbComments,
          source: 'bilibili',
        };
        store.setCache(cacheKey, out, 6 * 60 * 60 * 1000);
        return out;
      }
    } catch (err) {
      lastErr = err;
    }

    if (lastErr) {
      throw new Error(`拉取 B站弹幕失败：${lastErr.message}`);
    }
    return {
      cid: numCid,
      episodeId: numCid,
      count: 0,
      comments: [],
      source: 'bilibili',
    };
  }

  async function tryAutoMatchBilibili({ title, titleCn, epNum, displayTitle }) {
    const keywords = extractBestKeywords({ title, titleCn });
    if (keywords.length > 0) {
      const stripped = stripSeasonSuffix(keywords[0]);
      if (stripped && !keywords.includes(stripped)) keywords.push(stripped);
    }

    let lastSearchError = null;
    for (const kw of keywords) {
      let res;
      try {
        res = await searchBilibiliBangumi(kw);
      } catch (err) {
        lastSearchError = err;
        continue;
      }
      const candidates = [];
      for (const season of res.animes || []) {
        const score = Math.max(
          titleSimilarity(displayTitle, season.animeTitle),
          titleSimilarity(title || '', season.animeTitle),
          titleSimilarity(kw, season.animeTitle)
        );
        const isHkTw = /港澳台|僅限台灣|仅限台湾/i.test(season.animeTitle);
        const rankScore = score + (isHkTw ? 0 : 0.04);
        const picked = pickEpisodeByNumber(season.episodes || [], epNum, (e) => e.title);
        if (picked?.cid) {
          candidates.push({
            score,
            rankScore,
            cid: picked.cid,
            animeTitle: season.animeTitle,
            episodeTitle: picked.episodeTitle,
          });
        }
      }
      if (candidates.length > 0) {
        candidates.sort((a, b) => b.rankScore - a.rankScore);
        const viable = candidates.filter((c) => c.score >= 0.22).slice(0, 3);
        for (const best of viable) {
          try {
            const loaded = await getBilibiliCommentsByCid(best.cid);
            if (loaded.count > 0) {
              return {
                matched: true,
                mode: 'auto-bilibili',
                episodeId: best.cid,
                cid: best.cid,
                animeTitle: best.animeTitle,
                episodeTitle: best.episodeTitle,
                offsetSec: 0,
                count: loaded.count,
                comments: loaded.comments,
                source: 'bilibili',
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
    biliApiBase,
    fetchJson: fetchBilibiliJson,
    getAnimeEpisodes: getBilibiliSeasonEpisodes,
    search: searchBilibiliBangumi,
    getCommentsByCid: getBilibiliCommentsByCid,
    tryAutoMatch: tryAutoMatchBilibili,
  };
}
