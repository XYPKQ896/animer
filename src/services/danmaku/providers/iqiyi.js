import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { DEFAULT_USER_AGENT, fetchWithTimeout } from '../../../utils/http.js';
import { extractBestKeywords, extractEpisodeNumber, stripSeasonSuffix, titleSimilarity } from '../../../utils/text.js';
import {
  decodeXmlEntities,
  mapWithConcurrency,
  normalizeHexColor,
  pickEpisodeByNumber,
  readPbVarint,
  stripHtmlTags,
} from '../common.js';

const IQIYI_PAGE_ID_RE = /v_([A-Za-z0-9]+)\.html/i;
const IQIYI_TVID_RE = /(?:[?;&]|^)tvid=(\d+)/i;

/**
 * Converts an iQIYI page/media ID (e.g. `lmzehv13aw` or `movie_123456`) into its numeric `entity_id`.
 */
export function computeIqiyiEntityId(mediaId = '') {
  const raw = String(mediaId || '').trim();
  if (!/^(movie_)?[A-Za-z0-9]{1,24}$/.test(raw)) {
    throw new Error('无效的爱奇艺作品 ID');
  }
  const isMovie = raw.startsWith('movie_');
  const body = isMovie ? raw.slice(6) : raw;
  if (isMovie || /^\d+$/.test(body)) {
    const n = BigInt(body);
    if (n <= 0n) throw new Error('无效的爱奇艺数字作品 ID');
    return n.toString(10);
  }
  // Base-36 parse into BigInt (avoids IEEE-754 precision loss above 2^53)
  let n = 0n;
  for (const ch of body.toLowerCase()) {
    const code = ch.charCodeAt(0);
    const digit = code >= 48 && code <= 57 ? code - 48 : code >= 97 && code <= 122 ? code - 87 : -1;
    if (digit < 0) throw new Error('无效的爱奇艺 Base36 ID');
    n = n * 36n + BigInt(digit);
  }
  n ^= 0x75706971676cn;
  if (n < 900000n) {
    n = 100n * (n + 900000n);
  }
  return n.toString(10);
}

/**
 * Signs iQIYI `prelw/tvg/v2/lw/base_info` query parameters (`MD5(sorted k=v + &secret_key=howcuteitis)` uppercase).
 */
export function signIqiyiParams(params = {}) {
  const keys = Object.keys(params)
    .filter((k) => k !== 'sign' && params[k] !== undefined && params[k] !== null)
    .sort();
  const base = keys.map((k) => `${k}=${String(params[k])}`).join('&');
  return crypto.createHash('md5').update(`${base}&secret_key=howcuteitis`, 'utf8').digest('hex').toUpperCase();
}

/**
 * Builds the 2026 iQIYI 60-second `.br` danmaku segment URL (`cmts.iqiyi.com/bullet/...`).
 */
export function computeIqiyiSegmentUrl(base, tvid, page, segSeconds = 60) {
  const cleanBase = String(base || 'https://cmts.iqiyi.com/bullet').replace(/\/$/, '');
  const id = String(tvid || '').trim();
  const padded = `0000${id}`;
  const subPath = `${padded.slice(-4, -2)}/${padded.slice(-2)}`;
  const sig = crypto
    .createHash('md5')
    .update(`${id}_${segSeconds}_${page}cbzuw1259a`, 'utf8')
    .digest('hex')
    .slice(-8);
  return `${cleanBase}/${subPath}/${encodeURIComponent(id)}_${segSeconds}_${page}_${sig}.br`;
}

/**
 * Decompresses an iQIYI `.br` danmaku segment buffer (Brotli primary, zlib/gzip/raw fallback).
 */
export function decodeIqiyiSegmentBuffer(buf) {
  if (!buf || buf.length === 0) return Buffer.alloc(0);
  const data = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  const head = data.subarray(0, 16).toString('utf8').trimStart();
  if (head.startsWith('<?xml') || head.startsWith('<danmu') || head.startsWith('<bulletInfo')) {
    return data;
  }
  try {
    return zlib.brotliDecompressSync(data);
  } catch {
    // try legacy deflate/gzip/raw
  }
  if (data[0] === 0x1f && data[1] === 0x8b) {
    try {
      return zlib.gunzipSync(data);
    } catch {
      // fall through
    }
  }
  try {
    return zlib.inflateSync(data);
  } catch {
    try {
      return zlib.inflateRawSync(data);
    } catch {
      return data;
    }
  }
}

/**
 * Parses iQIYI XML danmaku segment (`<bulletInfo><content>...</content><showTime>...</showTime>...</bulletInfo>`).
 */
export function parseIqiyiXml(xmlText = '') {
  const raw = String(xmlText || '');
  if (!raw.trim()) return [];
  const list = [];

  const blockRe = /<bulletInfo\b[^>]*>([\s\S]*?)<\/bulletInfo>/gi;
  let bm;
  while ((bm = blockRe.exec(raw)) !== null) {
    const inner = bm[1];
    const cMatch = /<content\b[^>]*>([\s\S]*?)<\/content>/i.exec(inner);
    const tMatch = /<showTime\b[^>]*>([\s\S]*?)<\/showTime>/i.exec(inner);
    if (!cMatch || !tMatch) continue;
    const text = decodeXmlEntities(cMatch[1]).trim();
    const time = Number(String(tMatch[1]).trim());
    if (!text || !Number.isFinite(time) || time < 0) continue;

    const colorMatch = /<color\b[^>]*>([\s\S]*?)<\/color>/i.exec(inner);
    const posMatch = /<(?:position|contentType)\b[^>]*>([\s\S]*?)<\/(?:position|contentType)>/i.exec(inner);
    const posCode = posMatch ? Number(String(posMatch[1]).trim()) : 0;
    const mode = posCode === 100 ? 'top' : posCode === 200 ? 'bottom' : 'scroll';
    const color = normalizeHexColor(colorMatch ? colorMatch[1].trim() : '', '#ffffff');

    list.push({
      id: `iqiyi-xml-${list.length}-${time}`,
      time,
      mode,
      color,
      text,
      source: 'iqiyi',
      originPlatform: 'iqiyi',
    });
  }

  // Fallback for minimal XML containing flat <content>/<showTime> pairs without <bulletInfo>
  if (list.length === 0) {
    const contents = [];
    const times = [];
    const cRe = /<content\b[^>]*>([\s\S]*?)<\/content>/gi;
    const tRe = /<showTime\b[^>]*>([\s\S]*?)<\/showTime>/gi;
    let m;
    while ((m = cRe.exec(raw)) !== null) contents.push(decodeXmlEntities(m[1]).trim());
    while ((m = tRe.exec(raw)) !== null) times.push(Number(String(m[1]).trim()));
    const n = Math.min(contents.length, times.length);
    for (let i = 0; i < n; i++) {
      if (!contents[i] || !Number.isFinite(times[i]) || times[i] < 0) continue;
      list.push({
        id: `iqiyi-xml-${i}-${times[i]}`,
        time: times[i],
        mode: 'scroll',
        color: '#ffffff',
        text: contents[i],
        source: 'iqiyi',
        originPlatform: 'iqiyi',
      });
    }
  }

  return list.sort((a, b) => a.time - b.time);
}

function parseIqiyiProtoFields(buf) {
  const fields = [];
  let pos = 0;
  while (pos < buf.length) {
    const tagRes = readPbVarint(buf, pos);
    pos = tagRes.next;
    const tag = Number(tagRes.value);
    const number = tag >>> 3;
    const wireType = tag & 0x07;
    if (number === 0) break;

    if (wireType === 0) {
      const v = readPbVarint(buf, pos);
      pos = v.next;
      fields.push({ number, value: v.value.toString(), bytes: null });
    } else if (wireType === 1) {
      if (buf.length - pos < 8) break;
      pos += 8;
    } else if (wireType === 2) {
      const lenRes = readPbVarint(buf, pos);
      const len = Number(lenRes.value);
      const start = lenRes.next;
      if (len < 0 || start + len > buf.length) break;
      const slice = buf.subarray(start, start + len);
      pos = start + len;
      fields.push({ number, value: slice.toString('utf8'), bytes: slice });
    } else if (wireType === 5) {
      if (buf.length - pos < 4) break;
      pos += 4;
    } else {
      break;
    }
  }
  return fields;
}

/**
 * Zero-dependency Protobuf wire decoder for iQIYI `.br` danmaku segments:
 * top-level field 6 = time block -> field 1 = blockTime, field 2 = item -> field 2 = content, field 6 = showTime.
 */
export function parseIqiyiProto(buf) {
  if (!buf || buf.length === 0) return [];
  const data = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  const topFields = parseIqiyiProtoFields(data);
  const list = [];

  for (const field of topFields) {
    if (field.number !== 6 || !field.bytes || field.bytes.length === 0) continue;
    const block = parseIqiyiProtoFields(field.bytes);
    const blockTimeField = block.find((f) => f.number === 1);
    const blockTime = blockTimeField ? blockTimeField.value : '';

    for (const itemField of block) {
      if (itemField.number !== 2 || !itemField.bytes || itemField.bytes.length === 0) continue;
      const item = parseIqiyiProtoFields(itemField.bytes);
      const contentField = item.find((f) => f.number === 2);
      const rawContent = contentField ? contentField.value : '';
      const text = decodeXmlEntities(rawContent).trim();
      if (!text) continue;

      const showTimeField = item.find((f) => f.number === 6);
      const timeStr = (showTimeField && showTimeField.value) || blockTime;
      const time = Number(String(timeStr || '').trim());
      if (!Number.isFinite(time) || time < 0) continue;

      list.push({
        id: `iqiyi-pb-${list.length}-${time}`,
        time,
        mode: 'scroll',
        color: '#ffffff',
        text,
        source: 'iqiyi',
        originPlatform: 'iqiyi',
      });
    }
  }

  return list.sort((a, b) => a.time - b.time);
}

export function createIqiyiProvider({ config, store }) {
  const iqiyiSearchBase = (
    config.iqiyiSearchBase ||
    'https://mesh.if.iqiyi.com/portal/lw/search/homePageV3'
  ).replace(/\/$/, '');
  const iqiyiEpisodesBase = (
    config.iqiyiEpisodesBase ||
    'https://www.iqiyi.com/prelw/tvg/v2/lw/base_info'
  ).replace(/\/$/, '');
  const iqiyiDecodeBase = (config.iqiyiDecodeBase || 'https://pcw-api.iq.com/api/decode').replace(/\/$/, '');
  const iqiyiVideoInfoBase = (
    config.iqiyiVideoInfoBase ||
    'https://pcw-api.iqiyi.com/video/video/baseinfo'
  ).replace(/\/$/, '');
  const iqiyiDanmakuBase = (config.iqiyiDanmakuBase || 'https://cmts.iqiyi.com/bullet').replace(/\/$/, '');

  function isAllowedIqiyiMetadataUrl(rawUrl) {
    try {
      const u = new URL(rawUrl);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
      const allowed = new Set(['www.iqiyi.com', 'mesh.if.iqiyi.com']);
      try {
        allowed.add(new URL(iqiyiSearchBase).host);
      } catch {
        // ignore
      }
      try {
        allowed.add(new URL(iqiyiEpisodesBase).host);
      } catch {
        // ignore
      }
      return allowed.has(u.host);
    } catch {
      return false;
    }
  }

  /**
   * @param {string} endpoint
   * @returns {Promise<any>}
   */
  async function fetchIqiyiJson(endpoint) {
    const resp = await fetchWithTimeout(
      endpoint,
      {
        headers: {
          'User-Agent': DEFAULT_USER_AGENT,
          Referer: 'https://www.iqiyi.com/',
          Origin: 'https://www.iqiyi.com',
          Accept: 'application/json',
        },
      },
      10000
    );
    if (!resp.ok) {
      throw new Error(`爱奇艺接口返回 HTTP ${resp.status}`);
    }
    return resp.json();
  }

  function collectIqiyiEpisodeNodes(node, result, seen, depth = 0) {
    if (depth > 12 || !node) return;
    if (Array.isArray(node)) {
      for (const item of node) collectIqiyiEpisodeNodes(item, result, seen, depth + 1);
      return;
    }
    if (typeof node !== 'object') return;
    if (String(node.content_type ?? '') === '1') {
      const playUrl = String(node.play_url || '');
      const m = IQIYI_TVID_RE.exec(playUrl);
      if (m && !seen.has(m[1])) {
        const tvid = m[1];
        seen.add(tvid);
        let title = String(node.short_display_name || node.title || '').trim();
        const sub = String(node.subtitle || '').trim();
        if (sub && !title.includes(sub)) title = title ? `${title} · ${sub}` : sub;
        const cleanTitle = decodeXmlEntities(stripHtmlTags(title));
        const rawOrder = String(node.album_order ?? '').trim();
        const num =
          rawOrder && Number.isFinite(Number(rawOrder))
            ? Number(rawOrder)
            : extractEpisodeNumber(cleanTitle, result.length + 1);
        result.push({
          provider: 'iqiyi',
          tvid,
          episodeId: tvid,
          number: num,
          title: cleanTitle || String(num),
          episodeTitle: cleanTitle || `第 ${num} 话`,
        });
      }
      return;
    }
    for (const key of Object.keys(node).sort()) {
      collectIqiyiEpisodeNodes(node[key], result, seen, depth + 1);
    }
  }

  async function getIqiyiAnimeEpisodes(mediaId, animeTitleHint = '') {
    const cleanId = String(mediaId || '').trim();
    const entityId = computeIqiyiEntityId(cleanId);

    const cacheKey = `iqiyi:anime:${cleanId}`;
    const cached = store.getCache(cacheKey);
    if (cached && Array.isArray(cached.episodes) && cached.episodes.length > 0) {
      if (animeTitleHint && (!cached.animeTitle || cached.animeTitle.startsWith('爱奇艺 #'))) {
        return { ...cached, animeTitle: animeTitleHint };
      }
      return cached;
    }

    const params = {
      entity_id: entityId,
      device_id: 'qd5fwuaj4hunxxdgzwkcqmefeb3ww5hx',
      auth_cookie: '',
      user_id: '0',
      vip_type: '-1',
      vip_status: '0',
      conduit_id: '',
      pcv: '13.082.22866',
      app_version: '13.082.22866',
      ext: '',
      app_mode: 'standard',
      scale: '100',
      timestamp: String(Date.now()),
      src: 'pca_tvg',
      os: '',
      ad_ext: '{"r":"2.2.0-ares6-pure"}',
    };
    params.sign = signIqiyiParams(params);
    const u = new URL(iqiyiEpisodesBase);
    for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);

    const json = await fetchIqiyiJson(u.toString());
    if (Number(json?.status_code) !== 0 || !json?.data) {
      throw new Error('爱奇艺剧集元数据不可用');
    }

    if (cleanId.startsWith('movie_')) {
      let epId = entityId;
      for (const link of [json.data?.base_data?.share_url, json.data?.base_data?.page_url]) {
        const m = IQIYI_PAGE_ID_RE.exec(String(link || ''));
        if (m) {
          epId = m[1];
          break;
        }
      }
      const out = {
        provider: 'iqiyi',
        animeId: cleanId,
        animeTitle: String(animeTitleHint || json.data?.base_data?.title || '').trim() || `爱奇艺 #${cleanId}`,
        episodes: [{ provider: 'iqiyi', tvid: epId, episodeId: epId, number: 1, title: '正片', episodeTitle: '正片' }],
      };
      store.setCache(cacheKey, out, 6 * 60 * 60 * 1000);
      return out;
    }

    const tabs = Array.isArray(json.data?.template?.tabs) ? json.data.template.tabs : [];
    const episodes = [];
    const seen = new Set();
    const seenContinuations = new Set();

    for (const tab of tabs) {
      for (const block of Array.isArray(tab?.blocks) ? tab.blocks : []) {
        const bkType = String(block?.bk_type || '');
        const tagText = JSON.stringify(block?.tag || '');
        if (bkType !== 'album_episodes' && (bkType !== 'video_list' || !tagText.includes('episodes'))) {
          continue;
        }
        const groups = Array.isArray(block?.data?.data) ? block.data.data : [];
        for (const group of groups) {
          let videos = group?.videos;
          if (typeof videos === 'string' && videos.trim()) {
            const link = videos.trim();
            if (seenContinuations.has(link) || seenContinuations.size >= 10 || !isAllowedIqiyiMetadataUrl(link)) {
              continue;
            }
            seenContinuations.add(link);
            try {
              videos = await fetchIqiyiJson(link);
            } catch {
              continue;
            }
          }
          collectIqiyiEpisodeNodes(videos, episodes, seen, 0);
        }
      }
    }

    if (episodes.length === 0) return null;
    episodes.sort((a, b) => a.number - b.number);

    const out = {
      provider: 'iqiyi',
      animeId: cleanId,
      animeTitle: String(animeTitleHint || json.data?.base_data?.title || '').trim() || `爱奇艺 #${cleanId}`,
      episodes,
    };
    store.setCache(cacheKey, out, 6 * 60 * 60 * 1000);
    return out;
  }

  async function searchIqiyiAnime(keyword) {
    const q = String(keyword || '').trim();
    if (!q) return { animes: [] };

    const cacheKey = `iqiyi:search:${q.toLowerCase()}`;
    const cached = store.getCache(cacheKey);
    if (cached && Array.isArray(cached.animes) && cached.animes.length > 0) {
      return cached;
    }

    const u = new URL(iqiyiSearchBase);
    const params = {
      key: q,
      current_page: '1',
      mode: '1',
      source: 'input',
      suggest: '',
      pcv: '13.074.22699',
      version: '13.074.22699',
      pageNum: '1',
      pageSize: '25',
      pu: '',
      u: 'f6440fc5d919dca1aea12b6aff56e1c7',
      scale: '200',
      token: '',
      userVip: '0',
      conduit: '',
      vipType: '-1',
      os: '',
      osShortName: 'win10',
      dataType: '',
      appMode: '',
      ad: '{"lm":3,"azd":1000000000951,"azt":733,"position":"feed"}',
      adExt: '{"r":"2.1.5-ares6-pure"}',
    };
    for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);

    const json = await fetchIqiyiJson(u.toString());
    if (String(json?.code ?? '') === '-1' || !Array.isArray(json?.data?.templates)) {
      throw new Error('爱奇艺搜索暂不可用或被限流');
    }

    const supportedChannels = ['动漫', '电影', '电视剧', '综艺', '纪录片'];
    const candidates = [];
    const seen = new Set();

    for (const tpl of json.data.templates) {
      let albums = [];
      if (tpl?.template === 112 && Array.isArray(tpl.intentAlbumInfos)) {
        albums = tpl.intentAlbumInfos;
      } else if ([101, 102, 103].includes(Number(tpl?.template)) && tpl?.albumInfo) {
        albums = [tpl.albumInfo];
      }
      for (const item of albums) {
        if (!item?.title || item.btnText === '外站付费播放') continue;
        const channel = String(item.channel || '');
        if (!supportedChannels.some((ch) => channel.includes(ch))) continue;

        let id = '';
        if (channel.includes('电影')) {
          const qipu = String(item.qipuId ?? item.playQipuId ?? '').trim();
          if (/^\d+$/.test(qipu)) id = `movie_${qipu}`;
        } else {
          const m = IQIYI_PAGE_ID_RE.exec(String(item.pageUrl || ''));
          if (m) id = m[1];
        }
        if (!id || seen.has(id)) continue;
        seen.add(id);
        const animeTitle = decodeXmlEntities(stripHtmlTags(item.title)).trim();
        if (!animeTitle) continue;
        const sim = titleSimilarity(q, animeTitle);
        candidates.push({
          id,
          animeTitle,
          channel,
          score: sim + (channel.includes('动漫') ? 0.08 : 0),
        });
      }
    }

    candidates.sort((a, b) => b.score - a.score);
    const animes = [];
    for (const cand of candidates.slice(0, 3)) {
      try {
        const full = await getIqiyiAnimeEpisodes(cand.id, cand.animeTitle);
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

  async function decodeIqiyiVid(vid) {
    const data = await fetchIqiyiJson(
      `${iqiyiDecodeBase}/${encodeURIComponent(vid)}?platformId=3&modeCode=intl&langCode=sg`
    );
    if (String(data?.code ?? '') !== '0' || data?.data === undefined || data?.data === null) return '';
    return String(data.data).trim();
  }

  async function fetchIqiyiVideoInfo(tvid) {
    const data = await fetchIqiyiJson(`${iqiyiVideoInfoBase}/${encodeURIComponent(tvid)}`);
    if (String(data?.code ?? '') !== 'A00000' || !data?.data) {
      return { durationSec: 0, displayBarrage: false, ok: false };
    }
    const durationSec = Number(data.data.durationSec || 0);
    const displayBarrage = data.data.displayBarrage === undefined ? true : Boolean(data.data.displayBarrage);
    return { durationSec: Number.isFinite(durationSec) ? durationSec : 0, displayBarrage, ok: true };
  }

  async function getIqiyiCommentsByVid(vid) {
    const cleanVid = String(vid || '').trim();
    if (!cleanVid) throw new Error('无效的爱奇艺视频 ID');

    const cacheKey = `iqiyi:comment:${cleanVid}`;
    const cached = store.getCache(cacheKey);
    if (cached && cached.count > 0) return cached;

    let selectedTvid = cleanVid;
    let info = { durationSec: 0, displayBarrage: false, ok: false };

    if (/^\d+$/.test(cleanVid)) {
      try {
        info = await fetchIqiyiVideoInfo(cleanVid);
      } catch {
        info = { durationSec: 0, displayBarrage: false, ok: false };
      }
      if (!info.ok || info.durationSec <= 0) {
        try {
          const decoded = await decodeIqiyiVid(cleanVid);
          if (decoded && decoded !== cleanVid) {
            const alt = await fetchIqiyiVideoInfo(decoded);
            if (alt.ok && alt.durationSec > 0) {
              selectedTvid = decoded;
              info = alt;
            }
          }
        } catch {
          // keep original info
        }
      }
    } else {
      const decoded = await decodeIqiyiVid(cleanVid);
      if (decoded) {
        selectedTvid = decoded;
        try {
          info = await fetchIqiyiVideoInfo(decoded);
        } catch {
          info = { durationSec: 0, displayBarrage: false, ok: false };
        }
      }
      if ((!info.ok || info.durationSec <= 0) && selectedTvid !== cleanVid) {
        try {
          const fallbackInfo = await fetchIqiyiVideoInfo(cleanVid);
          if (fallbackInfo.ok && fallbackInfo.durationSec > 0) {
            selectedTvid = cleanVid;
            info = fallbackInfo;
          }
        } catch {
          // ignore
        }
      }
    }

    if (!info.ok || info.durationSec <= 0 || !info.displayBarrage) {
      return { tvid: selectedTvid, episodeId: cleanVid, count: 0, comments: [], source: 'iqiyi' };
    }

    const segmentCount = Math.min(90, Math.max(1, Math.ceil(info.durationSec / 60)));
    const pages = Array.from({ length: segmentCount }, (_, idx) => idx + 1);

    const chunks = await mapWithConcurrency(pages, 6, async (page) => {
      const segUrl = computeIqiyiSegmentUrl(iqiyiDanmakuBase, selectedTvid, page, 60);
      try {
        const resp = await fetchWithTimeout(
          segUrl,
          {
            headers: {
              'User-Agent': DEFAULT_USER_AGENT,
              'Accept-Encoding': 'br',
              Accept: 'application/octet-stream, */*',
            },
          },
          9000
        );
        if (resp.status === 404 || !resp.ok) return [];
        const rawBuf = Buffer.from(await resp.arrayBuffer());
        if (rawBuf.length === 0) return [];
        const decompressed = decodeIqiyiSegmentBuffer(rawBuf);
        if (decompressed.length === 0) return [];
        const head = decompressed.subarray(0, 16).toString('utf8').trimStart();
        if (head.startsWith('<')) {
          return parseIqiyiXml(decompressed.toString('utf8'));
        }
        return parseIqiyiProto(decompressed);
      } catch {
        return [];
      }
    });

    const comments = [];
    for (const arr of chunks) {
      for (const c of arr) comments.push(c);
    }
    comments.sort((a, b) => a.time - b.time);

    const out = {
      tvid: selectedTvid,
      episodeId: cleanVid,
      count: comments.length,
      comments,
      source: 'iqiyi',
    };
    if (comments.length > 0) {
      store.setCache(cacheKey, out, 6 * 60 * 60 * 1000);
    }
    return out;
  }

  async function tryAutoMatchIqiyi({ title, titleCn, epNum, displayTitle }) {
    const keywords = extractBestKeywords({ title, titleCn });
    if (keywords.length > 0) {
      const stripped = stripSeasonSuffix(keywords[0]);
      if (stripped && !keywords.includes(stripped)) keywords.push(stripped);
    }

    let lastErr = null;
    for (const kw of keywords) {
      let res;
      try {
        res = await searchIqiyiAnime(kw);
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
        if (picked?.tvid || picked?.episodeId) {
          candidates.push({
            score,
            tvid: picked.tvid || picked.episodeId,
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
            const loaded = await getIqiyiCommentsByVid(best.tvid);
            if (loaded.count > 0) {
              return {
                matched: true,
                mode: 'auto-iqiyi',
                episodeId: best.tvid,
                tvid: loaded.tvid || best.tvid,
                animeTitle: best.animeTitle,
                episodeTitle: best.episodeTitle,
                offsetSec: 0,
                count: loaded.count,
                comments: loaded.comments,
                source: 'iqiyi',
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
    getAnimeEpisodes: getIqiyiAnimeEpisodes,
    search: searchIqiyiAnime,
    getCommentsByVid: getIqiyiCommentsByVid,
    tryAutoMatch: tryAutoMatchIqiyi,
  };
}
