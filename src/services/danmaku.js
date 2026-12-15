import crypto from 'node:crypto';
import { fetchWithTimeout } from '../utils/http.js';
import { extractBestKeywords, normalizeTitle, stripSeasonSuffix, titleSimilarity } from '../utils/text.js';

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

function mapDandanMode(modeCode) {
  const code = Number(modeCode);
  if (code === 4) return 'bottom';
  if (code === 5) return 'top';
  return 'scroll';
}

export function parseDandanComments(rawComments = []) {
  const list = [];
  for (const item of rawComments) {
    const pParts = String(item.p || '').split(',');
    const time = Number(pParts[0] || 0);
    const mode = mapDandanMode(pParts[1] || 1);
    const color = intColorToHex(pParts[2] ?? 16777215);
    const text = String(item.m || '').trim();
    if (!text || !Number.isFinite(time)) continue;
    list.push({
      id: item.cid || `${time}-${list.length}`,
      time,
      mode,
      color,
      text,
      source: 'dandanplay',
    });
  }
  return list.sort((a, b) => a.time - b.time);
}

/**
 * Parses standard Bilibili / Dandanplay XML danmaku files:
 * <d p="time,mode,size,color,timestamp,pool,uid,dmid">text</d>
 */
export function parseBilibiliXml(xmlText = '') {
  const list = [];
  const regex = /<d\s+p="([^"]+)"[^>]*>([\s\S]*?)<\/d>/gi;
  let m;
  while ((m = regex.exec(xmlText)) !== null) {
    const parts = m[1].split(',');
    const time = Number(parts[0] || 0);
    const mode = mapDandanMode(parts[1] || 1);
    const color = intColorToHex(parts[3] ?? 16777215);
    const text = m[2]
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .trim();
    if (!text || !Number.isFinite(time)) continue;
    list.push({
      id: `xml-${list.length}`,
      time,
      mode,
      color,
      text,
      source: 'local-xml',
    });
  }
  return list.sort((a, b) => a.time - b.time);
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
    { id: 'd6', time: 4.0, mode: 'bottom', color: '#ffd666', text: '提示：在「设置」中填入弹弹play AppId / AppSecret 即可自动匹配全网聚合弹幕', source: 'demo' },
    { id: 'd7', time: 4.8, mode: 'scroll', color: '#ffffff', text: '2333333 这帧画质好舒服', source: 'demo' },
    { id: 'd8', time: 5.6, mode: 'scroll', color: '#b7eb8f', text: '支持一键换源换线路，切换时自动保留播放进度', source: 'demo' },
    { id: 'd9', time: 6.5, mode: 'scroll', color: '#ffffff', text: '也可以点右上角一键拉起本机 IINA 或 mpv 播放～', source: 'demo' },
    { id: 'd10', time: 7.4, mode: 'scroll', color: '#ffd591', text: '空降成功，精准续播到秒', source: 'demo' },
    { id: 'd11', time: 8.6, mode: 'top', color: '#ffffff', text: 'Canvas 60fps Retina 弹幕渲染流畅度测试', source: 'demo' },
    { id: 'd12', time: 9.8, mode: 'scroll', color: '#ffffff', text: '完结撒花（演示流 12 秒）', source: 'demo' },
  ];
}

export function createDanmakuService(config, store) {
  function getCredentials() {
    const settings = store.getSettings();
    const baseUrl = (settings.dandanplayBaseUrl || config.dandanplayBaseUrl || 'https://api.dandanplay.net').replace(/\/$/, '');
    const appId = (settings.dandanplayAppId || config.envDandanplayAppId || '').trim();
    const appSecret = (settings.dandanplayAppSecret || config.envDandanplayAppSecret || '').trim();
    const isOfficialHost = /api\.dandanplay\.net/i.test(baseUrl);
    return { baseUrl, appId, appSecret, isOfficialHost };
  }

  function buildAuthHeaders(apiPath) {
    const { appId, appSecret } = getCredentials();
    const headers = { Accept: 'application/json' };
    if (appId && appSecret) {
      const timestamp = Math.floor(Date.now() / 1000);
      const signature = generateDandanSignature(appId, timestamp, apiPath, appSecret);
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

    if (!resp.ok) {
      throw new Error(`弹弹play API 错误: HTTP ${resp.status}`);
    }

    const data = await resp.json();
    if (data && data.success === false) {
      throw new Error(data.errorMessage || `弹弹play 错误码 ${data.errorCode}`);
    }
    return data;
  }

  async function searchEpisodes(keyword, episodeNumber = '') {
    const q = String(keyword || '').trim();
    if (!q) return { animes: [] };

    const cacheKey = `ddp:search:${q.toLowerCase()}:${episodeNumber}`;
    const cached = store.getCache(cacheKey);
    if (cached) return cached;

    const data = await requestDandan('/api/v2/search/episodes', {
      anime: q,
      ...(episodeNumber ? { episode: String(episodeNumber) } : {}),
    });

    const animes = (data.animes || []).map((a) => ({
      animeId: a.animeId,
      animeTitle: a.animeTitle,
      type: a.type,
      typeDescription: a.typeDescription || '',
      episodes: (a.episodes || []).map((ep) => ({
        episodeId: ep.episodeId,
        episodeTitle: ep.episodeTitle,
      })),
    }));

    const out = { animes };
    store.setCache(cacheKey, out, 4 * 60 * 60 * 1000);
    return out;
  }

  async function getComments(episodeId, { withRelated = true } = {}) {
    const epId = Number(episodeId);
    if (!Number.isFinite(epId) || epId <= 0) {
      throw new Error('无效的弹幕库 episodeId');
    }

    const cacheKey = `ddp:comment:${epId}:${withRelated ? '1' : '0'}`;
    const cached = store.getCache(cacheKey);
    if (cached) return cached;

    const data = await requestDandan(`/api/v2/comment/${epId}`, {
      withRelated: withRelated ? 'true' : 'false',
      chConvert: '1',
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

  async function matchAndLoad({ animeId, title, titleCn, episodeNumber = 1, includeDemoFallback = true }) {
    const epNum = Number(episodeNumber) || 1;
    const displayTitle = titleCn || title || '演示番剧';

    // 1. Check persisted user manual binding first
    if (animeId) {
      const binding = store.getDanmakuBinding(animeId, epNum);
      if (binding && binding.dandan_episode_id) {
        try {
          const loaded = await getComments(binding.dandan_episode_id);
          return {
            matched: true,
            mode: 'bound',
            episodeId: binding.dandan_episode_id,
            animeTitle: binding.anime_title || displayTitle,
            episodeTitle: binding.episode_title || `第 ${epNum} 话`,
            offsetSec: binding.offset_sec || 0,
            count: loaded.count,
            comments: loaded.comments,
            source: 'dandanplay',
          };
        } catch {
          // fall through to search/fallback if offline
        }
      }
    }

    // 2. Auto-match via Dandanplay Open API using Chinese & Japanese titles
    const keywords = extractBestKeywords({ title, titleCn });
    if (keywords.length > 0) {
      const stripped = stripSeasonSuffix(keywords[0]);
      if (stripped && !keywords.includes(stripped)) keywords.push(stripped);
    }

    let lastError = null;
    let needsCredentials = false;

    for (const kw of keywords) {
      try {
        const res = await searchEpisodes(kw, epNum);
        const candidates = [];
        for (const anime of res.animes || []) {
          const score = Math.max(
            titleSimilarity(displayTitle, anime.animeTitle),
            titleSimilarity(title || '', anime.animeTitle),
            titleSimilarity(kw, anime.animeTitle)
          );
          for (const ep of anime.episodes || []) {
            candidates.push({
              score,
              animeId: anime.animeId,
              animeTitle: anime.animeTitle,
              episodeId: ep.episodeId,
              episodeTitle: ep.episodeTitle,
            });
          }
        }

        if (candidates.length > 0) {
          candidates.sort((a, b) => b.score - a.score);
          const best = candidates[0];
          const loaded = await getComments(best.episodeId);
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
            candidates: candidates.slice(0, 8),
          };
        }
      } catch (err) {
        lastError = err.message;
        if (err.code === 'MISSING_CREDENTIALS') {
          needsCredentials = true;
          break;
        }
      }
    }

    // 3. Clean fallback with optional demo danmaku for out-of-the-box testing
    const demoComments = includeDemoFallback ? buildDemoDanmaku(displayTitle, epNum) : [];
    return {
      matched: false,
      mode: includeDemoFallback ? 'demo' : 'empty',
      needsCredentials,
      error: lastError,
      episodeId: null,
      animeTitle: displayTitle,
      episodeTitle: `第 ${epNum} 话`,
      offsetSec: 0,
      count: demoComments.length,
      comments: demoComments,
      source: includeDemoFallback ? 'demo' : 'none',
    };
  }

  async function testConnection() {
    const start = Date.now();
    try {
      const res = await searchEpisodes('葬送的芙莉莲', 1);
      return {
        ok: true,
        latencyMs: Date.now() - start,
        message: `连接成功，匹配到 ${(res.animes || []).length} 部作品`,
      };
    } catch (err) {
      return {
        ok: false,
        latencyMs: Date.now() - start,
        needsCredentials: err.code === 'MISSING_CREDENTIALS',
        message: err.message,
      };
    }
  }

  return {
    generateSignature: generateDandanSignature,
    searchEpisodes,
    getComments,
    matchAndLoad,
    parseBilibiliXml,
    testConnection,
  };
}
