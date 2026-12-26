import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { DEFAULT_USER_AGENT, fetchWithTimeout } from '../utils/http.js';
import { extractBestKeywords, extractEpisodeNumber, stripSeasonSuffix, titleSimilarity } from '../utils/text.js';

/**
 * Generates official Dandanplay Open API v2 signature:
 * base64(sha256(AppId + Timestamp + Path + AppSecret))
 */
export function generateDandanSignature(appId, timestamp, apiPath, appSecret) {
  const payload = `${appId}${timestamp}${apiPath}${appSecret}`;
  return crypto.createHash('sha256').update(payload, 'utf8').digest('base64');
}

function intColorToHex(num) {
  const n = Number(num);
  if (!Number.isFinite(n) || n < 0) return '#ffffff';
  return `#${(n & 0xffffff).toString(16).padStart(6, '0')}`;
}

function mapDanmakuMode(modeCode) {
  const code = Number(modeCode);
  if (code === 4) return 'bottom';
  if (code === 5) return 'top';
  return 'scroll';
}

/**
 * Classifies Dandanplay's aggregated comment userId tag into Kazumi's sub-sources:
 * e.g. "[BiliBili]123" -> 'bilibili', "[Gamer]abc" -> 'gamer',
 * plain / "[DanDanPlay]" -> 'dandan', others ("[QQ]", "[AcFun]", "[5dm]") -> 'other'.
 */
export function detectOriginPlatform(userId = '') {
  const raw = String(userId || '').trim();
  if (/^\[bili/i.test(raw)) return 'bilibili';
  if (/^\[gamer\]/i.test(raw) || /^\[bahamut\]/i.test(raw)) return 'gamer';
  if (!raw || /^\d+$/.test(raw) || /^\[dandan/i.test(raw)) return 'dandan';
  if (/^\[[^\]]+\]/.test(raw)) return 'other';
  return 'dandan';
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
    const text = m[2]
      .replace(/&(lt|gt|amp|quot|#39|#x27);/g, (_, ent) => {
        if (ent === 'lt') return '<';
        if (ent === 'gt') return '>';
        if (ent === 'amp') return '&';
        if (ent === 'quot') return '"';
        return "'";
      })
      .trim();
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
 * Kazumi / pakku-style duplicate danmaku merger:
 * collapses normalized duplicate texts appearing within windowSec into a single comment with count >= 2.
 */
export function mergeDuplicateDanmaku(comments = [], windowSec = 15) {
  if (!Array.isArray(comments) || comments.length <= 1) return comments || [];
  const win = Math.max(1, Number(windowSec) || 15);
  const sorted = [...comments].sort((a, b) => a.time - b.time);
  const lastByKey = new Map();
  const out = [];

  for (const c of sorted) {
    const normKey = String(c.text || '')
      .toLowerCase()
      .replace(/[\s!！?？~～.。,，、·]+/g, '')
      .replace(/(.)\1{2,}/g, '$1$1');
    if (!normKey) continue;
    const prev = lastByKey.get(normKey);
    if (prev && c.time - prev.time <= win) {
      prev.count = (prev.count || 1) + 1;
    } else {
      const cloned = { ...c, count: c.count || 1 };
      lastByKey.set(normKey, cloned);
      out.push(cloned);
    }
  }
  return out;
}

/**
 * Compiles keyword / /regex/ shield rules and filters comments by originPlatform + shield list.
 */
export function filterDanmakuComments(
  comments = [],
  {
    sourceBilibili = true,
    sourceGamer = true,
    sourceDandan = true,
    sourceOther = true,
    shieldRules = [],
  } = {}
) {
  const matchers = [];
  for (const raw of shieldRules || []) {
    const rule = String(raw || '').trim();
    if (!rule) continue;
    if (rule.length >= 2 && rule.startsWith('/') && rule.lastIndexOf('/') > 0) {
      const lastSlash = rule.lastIndexOf('/');
      const pattern = rule.slice(1, lastSlash);
      const flags = rule.slice(lastSlash + 1).replace(/[^gimsuy]/g, '') || 'i';
      try {
        const re = new RegExp(pattern, flags);
        matchers.push((text) => re.test(text));
        continue;
      } catch {
        // invalid regex falls back to literal substring match
      }
    }
    const lower = rule.toLowerCase();
    matchers.push((text) => text.toLowerCase().includes(lower));
  }

  let shieldedCount = 0;
  let sourceHiddenCount = 0;
  const kept = [];

  for (const c of comments || []) {
    const plat = c.originPlatform || (c.source === 'bilibili' ? 'bilibili' : c.source === 'dandanplay' ? 'dandan' : 'other');
    if (
      (plat === 'bilibili' && !sourceBilibili) ||
      (plat === 'gamer' && !sourceGamer) ||
      (plat === 'dandan' && !sourceDandan) ||
      (plat === 'other' && !sourceOther)
    ) {
      sourceHiddenCount++;
      continue;
    }
    const txt = String(c.text || '');
    if (matchers.length > 0 && matchers.some((fn) => fn(txt))) {
      shieldedCount++;
      continue;
    }
    kept.push(c);
  }

  return { comments: kept, shieldedCount, sourceHiddenCount };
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

function stripHtmlTags(str = '') {
  return String(str || '').replace(/<[^>]+>/g, '').trim();
}

export function buildDemoDanmaku(animeTitle = '演示番剧', episodeNumber = 1) {
  const label = animeTitle || '演示番剧';
  const ep = Number(episodeNumber) || 1;
  return [
    { id: 'd1', time: 0.4, mode: 'top', color: '#3b9eff', text: `欢迎收看《${label}》第 ${ep} 话 · Animer 弹幕引擎已就绪`, source: 'demo' },
    { id: 'd2', time: 0.9, mode: 'scroll', color: '#ffffff', text: '前排打卡！macOS 本地看番体验真顺滑', source: 'demo' },
    { id: 'd3', time: 1.5, mode: 'scroll', color: '#ffe58f', text: '本地流媒体代理已自动处理 CORS 和防盗链 Referer 403', source: 'demo' },
    { id: 'd4', time: 2.2, mode: 'scroll', color: '#ffffff', text: '按 D 键可以快速开关弹幕，按 ? 查看全部快捷键', source: 'demo' },
    { id: 'd5', time: 3.1, mode: 'scroll', color: '#91d5ff', text: '名场面预警！OP 响起来了', source: 'demo' },
    { id: 'd6', time: 4.0, mode: 'bottom', color: '#ffd666', text: '提示：正式番剧默认自动匹配 B站公开弹幕，也可在设置接入弹弹play聚合弹幕', source: 'demo' },
    { id: 'd7', time: 4.8, mode: 'scroll', color: '#ffffff', text: '2333333 这帧画质好舒服', source: 'demo' },
    { id: 'd8', time: 5.6, mode: 'scroll', color: '#b7eb8f', text: '支持一键换源换线路，切换时自动保留播放进度', source: 'demo' },
    { id: 'd9', time: 6.5, mode: 'scroll', color: '#ffffff', text: '也可以点下方按钮一键拉起本机 IINA 或 mpv 播放～', source: 'demo' },
    { id: 'd10', time: 7.4, mode: 'scroll', color: '#ffd591', text: '空降成功，精准续播到秒', source: 'demo' },
    { id: 'd11', time: 8.6, mode: 'top', color: '#ffffff', text: 'Canvas 60fps Retina 弹幕渲染流畅度测试', source: 'demo' },
    { id: 'd12', time: 9.8, mode: 'scroll', color: '#ffffff', text: '完结撒花（演示流 12 秒）', source: 'demo' },
  ];
}

function pickEpisodeByNumber(episodes = [], targetEpNum = 1, getTitleFn = (e) => e.title || '') {
  if (!Array.isArray(episodes) || episodes.length === 0) return null;
  const target = Number(targetEpNum) || 1;

  // Filter out trailers / PVs when main episodes exist
  const nonPv = episodes.filter(
    (e) =>
      !/(?:^|\s)(?:pv|cm|预告|預告|花絮|宣传|宣傳)/i.test(getTitleFn(e)) &&
      !(e.badge && /预告|預告|pv/i.test(String(e.badge)))
  );
  const pool = nonPv.length > 0 ? nonPv : episodes;

  // 1. Exact numeric title / number match
  for (let i = 0; i < pool.length; i++) {
    const ep = pool[i];
    const num = ep.number !== undefined ? Number(ep.number) : extractEpisodeNumber(getTitleFn(ep), i + 1);
    if (num === target) return ep;
  }

  // 2. Fallback to 1-based positional index if within bounds
  if (target >= 1 && target <= pool.length) {
    return pool[target - 1];
  }

  return pool[0];
}

export function createDanmakuService(config, store) {
  const biliApiBase = (config.bilibiliApiBase || process.env.BILIBILI_API_BASE || 'https://api.bilibili.com').replace(/\/$/, '');
  const biliCommentBase = (config.bilibiliCommentBase || process.env.BILIBILI_COMMENT_BASE || 'https://comment.bilibili.com').replace(/\/$/, '');
  const biliWebBase = (config.bilibiliWebBase || 'https://www.bilibili.com').replace(/\/$/, '');

  let cachedBuvidCookie = '';
  let cachedBuvidExpires = 0;

  function getCredentials() {
    const settings = store.getSettings();
    let baseUrl = (settings.dandanplayBaseUrl || config.dandanplayBaseUrl || 'https://api.dandanplay.net').trim();
    baseUrl = baseUrl.replace(/\/api\/v2\/?$/i, '').replace(/\/$/, '');
    const appId = (settings.dandanplayAppId || config.envDandanplayAppId || '').trim();
    const appSecret = (settings.dandanplayAppSecret || config.envDandanplayAppSecret || '').trim();
    const isOfficialHost = /api\.dandanplay\.net/i.test(baseUrl);
    const provider = settings.danmakuProvider || 'auto'; // 'auto' | 'dandanplay' | 'bilibili'
    const dandanConfigured = !isOfficialHost || Boolean(appId && appSecret);
    return { baseUrl, appId, appSecret, isOfficialHost, provider, dandanConfigured };
  }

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

  // ---- Dandanplay Methods ----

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
    if (cached) return cached;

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
    store.setCache(cacheKey, out, 4 * 60 * 60 * 1000);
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
    if (cached) return cached;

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
    store.setCache(cacheKey, out, 6 * 60 * 60 * 1000);
    return out;
  }

  // ---- Zero-Config Public Bilibili Bangumi Danmaku Engine ----

  async function ensureBilibiliCookie() {
    if (cachedBuvidCookie && Date.now() < cachedBuvidExpires) {
      return cachedBuvidCookie;
    }
    try {
      // Grab anonymous buvid3 cookie from Bilibili public finger/spi endpoint (zero auth needed!)
      const spiResp = await fetchWithTimeout(
        `${biliApiBase}/x/frontend/finger/spi`,
        {
          headers: {
            'User-Agent': DEFAULT_USER_AGENT,
            Referer: `${biliWebBase}/`,
          },
        },
        6000
      );
      if (spiResp.ok) {
        const spi = await spiResp.json().catch(() => null);
        if (spi?.data?.b_3) {
          cachedBuvidCookie = `buvid3=${spi.data.b_3}; buvid4=${spi.data.b_4 || ''}`;
          cachedBuvidExpires = Date.now() + 6 * 60 * 60 * 1000;
          return cachedBuvidCookie;
        }
      }
    } catch {
      // fallback below
    }
    const randHex = crypto.randomBytes(16).toString('hex').toUpperCase();
    cachedBuvidCookie = `buvid3=${randHex}infoc`;
    cachedBuvidExpires = Date.now() + 60 * 60 * 1000;
    return cachedBuvidCookie;
  }

  async function fetchBilibiliJson(url, { needCookie = false } = {}) {
    const headers = {
      'User-Agent': DEFAULT_USER_AGENT,
      Referer: `${biliWebBase}/`,
      Accept: 'application/json',
    };
    if (needCookie) {
      headers.Cookie = await ensureBilibiliCookie();
    }
    const resp = await fetchWithTimeout(url, { headers }, 9000);
    if (!resp.ok) throw new Error(`B站接口返回 HTTP ${resp.status}`);
    const data = await resp.json();
    if (data && data.code !== undefined && data.code !== 0) {
      throw new Error(data.message || `B站接口错误码 ${data.code}`);
    }
    return data;
  }

  async function getBilibiliSeasonEpisodes(seasonId) {
    const ssId = Number(seasonId);
    if (!Number.isFinite(ssId) || ssId <= 0) return null;
    const cacheKey = `bili:season:${ssId}`;
    const cached = store.getCache(cacheKey);
    if (cached) return cached;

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
    store.setCache(cacheKey, out, 6 * 60 * 60 * 1000);
    return out;
  }

  async function searchBilibiliBangumi(keyword) {
    const q = String(keyword || '').trim();
    if (!q) return { animes: [] };

    const cacheKey = `bili:search:${q.toLowerCase()}`;
    const cached = store.getCache(cacheKey);
    if (cached) return cached;

    const searchTypes = ['media_bangumi', 'media_ft'];
    const rawSeasons = [];

    for (const sType of searchTypes) {
      try {
        const url = `${biliApiBase}/x/web-interface/search/type?search_type=${sType}&keyword=${encodeURIComponent(q)}&page=1`;
        const data = await fetchBilibiliJson(url, { needCookie: true });
        const list = data?.data?.result || [];
        for (const item of list.slice(0, 6)) {
          if (!item.season_id) continue;
          rawSeasons.push({
            seasonId: Number(item.season_id),
            animeTitle: stripHtmlTags(item.title || ''),
            score: titleSimilarity(q, stripHtmlTags(item.title || '')),
          });
        }
      } catch {
        // try next search type
      }
      if (rawSeasons.length >= 4) break;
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
    store.setCache(cacheKey, out, 4 * 60 * 60 * 1000);
    return out;
  }

  async function getBilibiliCommentsByCid(cid) {
    const numCid = Number(cid);
    if (!Number.isFinite(numCid) || numCid <= 0) {
      throw new Error('无效的 B站弹幕 cid');
    }

    const cacheKey = `bili:comment:${numCid}`;
    const cached = store.getCache(cacheKey);
    if (cached) return cached;

    const urls = [
      `${biliCommentBase}/${numCid}.xml`,
      `${biliApiBase}/x/v1/dm/list.so?oid=${numCid}`,
    ];

    let lastErr = null;
    for (const targetUrl of urls) {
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
        const out = {
          cid: numCid,
          episodeId: numCid,
          count: comments.length,
          comments,
          source: 'bilibili',
        };
        store.setCache(cacheKey, out, 6 * 60 * 60 * 1000);
        return out;
      } catch (err) {
        lastErr = err;
      }
    }

    throw new Error(`拉取 B站弹幕 XML 失败：${lastErr?.message || '未知错误'}`);
  }

  /**
   * Resolves a pasted Bilibili URL / BV / ep / ss ID directly to real B站弹幕!
   */
  async function loadFromBilibiliLink(input, episodeNumber = 1) {
    const raw = String(input || '').trim();
    if (!raw) throw new Error('请输入 B站番剧/视频链接、BV号、ep号或 ss号');

    // 1. Direct ep ID (e.g. bilibili.com/bangumi/play/ep123456 or ep123456)
    const epMatch = /\bep(\d+)\b/i.exec(raw);
    if (epMatch) {
      const epId = Number(epMatch[1]);
      const data = await fetchBilibiliJson(`${biliApiBase}/pgc/view/web/season?ep_id=${epId}`);
      const res = data.result || {};
      const ep = (res.episodes || []).find((e) => Number(e.id) === epId) || res.episodes?.[0];
      if (!ep?.cid) throw new Error('未能从该 B站 ep 链接提取 cid');
      const loaded = await getBilibiliCommentsByCid(ep.cid);
      return {
        matched: true,
        source: 'bilibili',
        seasonId: Number(res.season_id || 0) || null,
        cid: ep.cid,
        episodeId: ep.cid,
        animeTitle: res.title || '',
        episodeTitle: ep.long_title ? `第 ${ep.title} 话 · ${ep.long_title}` : `第 ${ep.title} 话`,
        count: loaded.count,
        comments: loaded.comments,
      };
    }

    // 2. Direct ss ID (e.g. bilibili.com/bangumi/play/ss12345 or ss12345)
    const ssMatch = /\bss(\d+)\b/i.exec(raw);
    if (ssMatch) {
      const season = await getBilibiliSeasonEpisodes(Number(ssMatch[1]));
      if (!season || !season.episodes.length) throw new Error('未找到该 B站季度的剧集');
      const ep = pickEpisodeByNumber(season.episodes, episodeNumber, (e) => e.title);
      const loaded = await getBilibiliCommentsByCid(ep.cid);
      return {
        matched: true,
        source: 'bilibili',
        seasonId: season.seasonId,
        cid: ep.cid,
        episodeId: ep.cid,
        animeTitle: season.animeTitle,
        episodeTitle: ep.episodeTitle,
        count: loaded.count,
        comments: loaded.comments,
      };
    }

    // 3. BV video ID (e.g. BV1xx411c7mD)
    const bvMatch = /\b(BV[0-9A-Za-z]{10})\b/.exec(raw);
    if (bvMatch) {
      const bvid = bvMatch[1];
      const data = await fetchBilibiliJson(`${biliApiBase}/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`);
      const v = data.data || {};
      const pages = Array.isArray(v.pages) ? v.pages : [];
      const page = pages[Math.max(0, (Number(episodeNumber) || 1) - 1)] || pages[0];
      const cid = page?.cid || v.cid;
      if (!cid) throw new Error('未能从该 BV 号获取 cid');
      const loaded = await getBilibiliCommentsByCid(cid);
      return {
        matched: true,
        source: 'bilibili',
        cid,
        episodeId: cid,
        animeTitle: v.title || bvid,
        episodeTitle: page?.part || '正片',
        count: loaded.count,
        comments: loaded.comments,
      };
    }

    // 4. Direct numeric cid
    if (/^\d{6,12}$/.test(raw)) {
      const loaded = await getBilibiliCommentsByCid(Number(raw));
      return {
        matched: true,
        source: 'bilibili',
        cid: Number(raw),
        episodeId: Number(raw),
        animeTitle: `B站弹幕 #${raw}`,
        episodeTitle: `第 ${episodeNumber} 话`,
        count: loaded.count,
        comments: loaded.comments,
      };
    }

    throw new Error('未能识别 B站链接格式（支持 ep号、ss号、BV号 或纯数字 cid）');
  }

  // ---- Unified Search & Auto-Match Orchestrator ----

  async function searchAllProviders(keyword, episodeNumber = '') {
    const q = String(keyword || '').trim();
    if (!q) return { animes: [], errors: [] };

    const { provider, dandanConfigured } = getCredentials();
    const tasks = [];

    if (provider !== 'bilibili' && dandanConfigured) {
      tasks.push(
        searchDandanEpisodes(q, episodeNumber)
          .then((r) => ({ ok: true, animes: r.animes || [] }))
          .catch((e) => ({ ok: false, error: `弹弹play: ${e.message}`, animes: [] }))
      );
    }

    if (provider !== 'dandanplay') {
      tasks.push(
        searchBilibiliBangumi(q)
          .then((r) => ({ ok: true, animes: r.animes || [] }))
          .catch((e) => ({ ok: false, error: `B站公开库: ${e.message}`, animes: [] }))
      );
    }

    if (tasks.length === 0) {
      return {
        animes: [],
        errors: ['未配置弹弹play AppId / AppSecret，请在设置中填写凭证或将弹幕模式设为「智能自动 / B站公开弹幕」'],
      };
    }

    const settled = await Promise.all(tasks);
    const animes = [];
    const errors = [];
    for (const s of settled) {
      if (s.animes?.length) animes.push(...s.animes);
      if (s.error) errors.push(s.error);
    }
    return { animes, errors };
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

  async function tryAutoMatchBilibili({ title, titleCn, epNum, displayTitle }) {
    const keywords = extractBestKeywords({ title, titleCn });
    if (keywords.length > 0) {
      const stripped = stripSeasonSuffix(keywords[0]);
      if (stripped && !keywords.includes(stripped)) keywords.push(stripped);
    }

    for (const kw of keywords) {
      const res = await searchBilibiliBangumi(kw);
      const candidates = [];
      for (const season of res.animes || []) {
        const score = Math.max(
          titleSimilarity(displayTitle, season.animeTitle),
          titleSimilarity(title || '', season.animeTitle),
          titleSimilarity(kw, season.animeTitle)
        );
        const picked = pickEpisodeByNumber(season.episodes || [], epNum, (e) => e.title);
        if (picked?.cid) {
          candidates.push({
            score,
            cid: picked.cid,
            animeTitle: season.animeTitle,
            episodeTitle: picked.episodeTitle,
          });
        }
      }
      if (candidates.length > 0) {
        candidates.sort((a, b) => b.score - a.score);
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
          } catch {
            // try next candidate season
          }
        }
      }
    }
    return null;
  }

  async function getAnimeEpisodes(remoteAnimeId, provider = 'dandanplay') {
    if (provider === 'bilibili') {
      const season = await getBilibiliSeasonEpisodes(remoteAnimeId);
      if (!season) throw new Error('未能获取该 B站季度剧集列表');
      return season;
    }
    const bangumi = await getDandanBangumiEpisodes(remoteAnimeId);
    if (!bangumi) throw new Error('未能获取该弹弹play 番剧剧集列表');
    return bangumi;
  }

  async function matchAndLoad({ animeId, title, titleCn, episodeNumber = 1, includeDemoFallback = false }) {
    const epNum = Number(episodeNumber) || 1;
    const displayTitle = titleCn || title || '演示番剧';
    const { provider, dandanConfigured } = getCredentials();
    const seriesBinding = animeId ? store.getDanmakuSeriesBinding(animeId) : null;

    // 1. Check persisted per-episode manual binding first (negative episodeId encodes Bilibili cid cleanly)
    if (animeId) {
      const binding = store.getDanmakuBinding(animeId, epNum);
      if (binding && binding.dandan_episode_id) {
        try {
          const rawId = Number(binding.dandan_episode_id);
          const isBiliBinding = rawId < 0;
          const loaded = isBiliBinding
            ? await getBilibiliCommentsByCid(Math.abs(rawId))
            : await getDandanComments(rawId);
          return {
            matched: true,
            mode: 'bound',
            episodeId: Math.abs(rawId),
            animeTitle: binding.anime_title || displayTitle,
            episodeTitle: binding.episode_title || `第 ${epNum} 话`,
            offsetSec: binding.offset_sec || 0,
            count: loaded.count,
            comments: loaded.comments,
            source: isBiliBinding ? 'bilibili' : 'dandanplay',
            seriesBinding,
          };
        } catch {
          // fall through to series binding / auto-match
        }
      }
    }

    // 2. Kazumi cross-episode sticky series binding: keep using the user's manually chosen season across episodes!
    if (seriesBinding && seriesBinding.remote_anime_id) {
      try {
        const targetEpNum = Math.max(1, epNum + Number(seriesBinding.episode_offset || 0));
        const season = await getAnimeEpisodes(Number(seriesBinding.remote_anime_id), seriesBinding.provider);
        if (season && Array.isArray(season.episodes) && season.episodes.length > 0) {
          const picked = pickEpisodeByNumber(
            season.episodes,
            targetEpNum,
            (e) => e.title || e.episodeTitle || ''
          );
          if (picked) {
            const isBili = seriesBinding.provider === 'bilibili';
            const targetId = isBili ? picked.cid || picked.episodeId : picked.episodeId;
            const loaded = isBili
              ? await getBilibiliCommentsByCid(targetId)
              : await getDandanComments(targetId);
            return {
              matched: true,
              mode: 'series-bound',
              episodeId: targetId,
              cid: isBili ? targetId : undefined,
              animeTitle: season.animeTitle || seriesBinding.anime_title || displayTitle,
              episodeTitle: picked.episodeTitle || `第 ${epNum} 话`,
              offsetSec: 0,
              count: loaded.count,
              comments: loaded.comments,
              source: isBili ? 'bilibili' : 'dandanplay',
              seriesBinding,
            };
          }
        }
      } catch {
        // fall through to auto-match if sticky remote source temporarily fails
      }
    }

    const errors = [];
    let needsCredentials = false;

    // 3. Provider order based on user setting
    const order =
      provider === 'bilibili'
        ? ['bilibili']
        : provider === 'dandanplay'
          ? ['dandanplay']
          : dandanConfigured
            ? ['dandanplay', 'bilibili']
            : ['bilibili', 'dandanplay'];

    for (const p of order) {
      if (p === 'dandanplay') {
        if (!dandanConfigured) {
          needsCredentials = true;
          continue;
        }
        try {
          const hit = await tryAutoMatchDandan({ animeId, title, titleCn, epNum, displayTitle });
          if (hit) return { ...hit, seriesBinding };
        } catch (err) {
          errors.push(`弹弹play: ${err.message}`);
          if (err.code === 'MISSING_CREDENTIALS') needsCredentials = true;
        }
      } else if (p === 'bilibili') {
        try {
          const hit = await tryAutoMatchBilibili({ title, titleCn, epNum, displayTitle });
          if (hit) return { ...hit, seriesBinding };
        } catch (err) {
          errors.push(`B站弹幕: ${err.message}`);
        }
      }
    }

    // 4. Demo fallback ONLY when explicitly requested (e.g., playing built-in test source)
    if (includeDemoFallback) {
      const demoComments = buildDemoDanmaku(displayTitle, epNum);
      return {
        matched: false,
        mode: 'demo',
        needsCredentials,
        error: errors.join('；') || null,
        episodeId: null,
        animeTitle: displayTitle,
        episodeTitle: `第 ${epNum} 话`,
        offsetSec: 0,
        count: demoComments.length,
        comments: demoComments,
        source: 'demo',
        seriesBinding,
      };
    }

    return {
      matched: false,
      mode: 'empty',
      needsCredentials,
      error: errors.join('；') || '未自动匹配到对应弹幕库，请在右侧「弹幕」面板手动搜索或粘贴 B站链接',
      episodeId: null,
      animeTitle: displayTitle,
      episodeTitle: `第 ${epNum} 话`,
      offsetSec: 0,
      count: 0,
      comments: [],
      source: 'none',
      seriesBinding,
    };
  }

  async function testConnection() {
    const start = Date.now();
    const { provider, dandanConfigured } = getCredentials();
    if (provider === 'bilibili' || (!dandanConfigured && provider === 'auto')) {
      try {
        const res = await searchBilibiliBangumi('葬送的芙莉莲');
        return {
          ok: (res.animes || []).length > 0,
          latencyMs: Date.now() - start,
          provider: 'bilibili',
          message:
            (res.animes || []).length > 0
              ? `B站公开弹幕库可用（免配置，匹配到 ${res.animes.length} 部作品）`
              : 'B站搜索暂未返回结果，可在设置中配置弹弹play 凭证',
        };
      } catch (err) {
        return {
          ok: false,
          latencyMs: Date.now() - start,
          provider: 'bilibili',
          message: `B站弹幕连接失败：${err.message}`,
        };
      }
    }

    try {
      const res = await searchDandanEpisodes('葬送的芙莉莲', 1);
      return {
        ok: true,
        latencyMs: Date.now() - start,
        provider: 'dandanplay',
        message: `弹弹play 连接成功，匹配到 ${(res.animes || []).length} 部作品`,
      };
    } catch (err) {
      return {
        ok: false,
        latencyMs: Date.now() - start,
        provider: 'dandanplay',
        needsCredentials: err.code === 'MISSING_CREDENTIALS',
        message: err.message,
      };
    }
  }

  return {
    generateSignature: generateDandanSignature,
    searchEpisodes: searchAllProviders,
    getAnimeEpisodes,
    getComments: getDandanComments,
    getBilibiliCommentsByCid,
    loadFromBilibiliLink,
    matchAndLoad,
    parseBilibiliXml,
    decodeBilibiliXmlBuffer,
    mergeDuplicateDanmaku,
    filterDanmakuComments,
    detectOriginPlatform,
    testConnection,
  };
}
