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

/**
 * Converts a signed 32-bit ARGB integer (used by Animeko, e.g. -1 = white, -65536 = red)
 * into a lowercase #rrggbb hex color string.
 */
export function argbIntToHex(num) {
  const n = Number(num);
  if (!Number.isFinite(n)) return '#ffffff';
  return `#${((Math.trunc(n) >>> 0) & 0xffffff).toString(16).padStart(6, '0')}`;
}

function normalizeHexColor(raw, fallback = '#ffffff') {
  if (raw === null || raw === undefined || raw === '') return fallback;
  if (typeof raw === 'number') return argbIntToHex(raw);
  const s = String(raw).trim();
  if (/^#[0-9a-f]{6}$/i.test(s)) return s.toLowerCase();
  if (/^[0-9a-f]{6}$/i.test(s)) return `#${s.toLowerCase()}`;
  if (/^#[0-9a-f]{8}$/i.test(s)) return `#${s.slice(3).toLowerCase()}`;
  if (/^0x[0-9a-f]+$/i.test(s)) return argbIntToHex(parseInt(s, 16));
  if (/^-?\d+$/.test(s)) return argbIntToHex(Number(s));
  return fallback;
}

function decodeXmlEntities(str = '') {
  return String(str || '').replace(/&(#x[0-9a-f]+|#\d+|lt|gt|amp|quot|apos);/gi, (full, ent) => {
    const low = ent.toLowerCase();
    if (low === 'lt') return '<';
    if (low === 'gt') return '>';
    if (low === 'amp') return '&';
    if (low === 'quot') return '"';
    if (low === 'apos') return "'";
    if (low.startsWith('#x')) {
      const cp = parseInt(low.slice(2), 16);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : full;
    }
    if (low.startsWith('#')) {
      const cp = parseInt(low.slice(1), 10);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : full;
    }
    return full;
  });
}

async function mapWithConcurrency(items = [], concurrency = 6, workerFn) {
  const list = Array.isArray(items) ? items : [];
  if (list.length === 0) return [];
  const limit = Math.max(1, Math.min(concurrency, list.length));
  const results = new Array(list.length);
  let cursor = 0;
  async function runWorker() {
    while (cursor < list.length) {
      const idx = cursor++;
      results[idx] = await workerFn(list[idx], idx);
    }
  }
  await Promise.all(Array.from({ length: limit }, () => runWorker()));
  return results;
}

function mapDanmakuMode(modeCode) {
  const code = Number(modeCode);
  if (code === 4) return 'bottom';
  if (code === 5) return 'top';
  return 'scroll';
}

/**
 * Classifies aggregated comment userId tags into source platforms:
 * "[BiliBili]123" -> 'bilibili', "[Animeko]1" -> 'animeko',
 * "[QQ]99" / "[Tencent]" -> 'tencent', "[iQIYI]" / "[爱奇艺]" -> 'iqiyi',
 * "[Gamer]abc" -> 'gamer', plain / "[DanDanPlay]" -> 'dandan', others ("[AcFun]", "[5dm]") -> 'other'.
 */
export function detectOriginPlatform(userId = '') {
  const raw = String(userId || '').trim();
  if (/^\[bili/i.test(raw)) return 'bilibili';
  if (/^\[animeko\]/i.test(raw)) return 'animeko';
  if (/^\[(qq|tencent|腾讯)\]/i.test(raw)) return 'tencent';
  if (/^\[(iqiyi|爱奇艺)\]/i.test(raw)) return 'iqiyi';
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
    sourceAnimeko = true,
    sourceTencent = true,
    sourceIqiyi = true,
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
    const plat =
      c.originPlatform ||
      (['bilibili', 'animeko', 'tencent', 'iqiyi', 'gamer'].includes(c.source)
        ? c.source
        : c.source === 'dandanplay'
          ? 'dandan'
          : 'other');
    if (
      (plat === 'bilibili' && !sourceBilibili) ||
      (plat === 'animeko' && !sourceAnimeko) ||
      (plat === 'tencent' && !sourceTencent) ||
      (plat === 'iqiyi' && !sourceIqiyi) ||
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

function readPbVarint(buf, offset) {
  let result = 0n;
  let shift = 0n;
  let pos = offset;
  while (pos < buf.length && shift <= 63n) {
    const byte = buf[pos++];
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      return { value: result, next: pos };
    }
    shift += 7n;
  }
  return { value: result, next: buf.length };
}

function skipPbField(buf, pos, wireType) {
  if (wireType === 0) {
    return readPbVarint(buf, pos).next;
  }
  if (wireType === 1) {
    return Math.min(buf.length, pos + 8);
  }
  if (wireType === 2) {
    const len = readPbVarint(buf, pos);
    return Math.min(buf.length, len.next + Number(len.value));
  }
  if (wireType === 5) {
    return Math.min(buf.length, pos + 4);
  }
  return buf.length;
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

// Space-separated Simplified->Traditional character pairs for common anime titles (Bahamut search)
const ANIME_S2T_ENTRIES = (
  '莲蓮 灭滅 进進 击擊 战戰 龙龍 剑劍 转轉 异異 恋戀 樱櫻 蓝藍 档檔 圣聖 骑騎 猎獵 银銀 术術 师師 团團 ' +
  '药藥 馆館 语語 录錄 记記 传傳 说說 梦夢 响響 声聲 绘繪 线線 终終 极極 绝絕 对對 无無 双雙 铁鐵 钢鋼 ' +
  '炼煉 侦偵 间間 谍諜 过過 学學 园園 爱愛 独獨 苍蒼 红紅 绿綠 辉輝 闪閃 铃鈴 兰蘭 剧劇 场場 编編 续續 ' +
  '话話 纪紀 国國 动動 画畫 风風 云雲 电電 车車 门門 马馬 鸟鳥 鱼魚 凤鳳 恶惡 灵靈 机機 枪槍 炮砲 舰艦 ' +
  '队隊 军軍 长長 将將 帅帥 后後 宫宮 边邊 东東 亚亞 欧歐 陆陸 岛島 湾灣 雾霧 鸣鳴 杀殺 复復 归歸 来來 ' +
  '见見 闻聞 听聽 视視 觉覺 时時 历歷 书書 页頁 张張 纸紙 笔筆 图圖 鉴鑑 宝寶 库庫 屿嶼 际際 飞飛 织織 ' +
  '装裝 饰飾 发髮 丝絲 泪淚 脸臉 颊頰 齿齒 脚腳 昼晝 晓曉 岁歲 华華 节節 庆慶 礼禮 仪儀 谣謠 调調 乐樂 ' +
  '词詞 灯燈 冻凍 温溫 热熱 欢歡 伤傷 恼惱 叹嘆 约約 羁羈 绊絆 缘緣 运運 轮輪 回迴 恒恆 间間 迹跡 现現 ' +
  '实實 虚虛 构構 谎謊 伪偽 镜鏡 谜謎 题題 证證 据據 审審 罚罰 赎贖 护護 卫衛 执執 仆僕 从從 贵貴 领領 ' +
  '庄莊 镇鎮 桥橋 楼樓 阁閣 树樹 峡峽 遗遺 废廢 堂堂 会會 医醫 课課 竞競 赛賽 军軍 胜勝 败敗 挑挑 决決 ' +
  '斗鬥 负負 脉脈 骼骼 体體 识識 忆憶 苏蘇 旅旅 险險 寻尋 藏藏 财財 币幣 钻鑽 项項 链鏈 权權 铠鎧 头頭 ' +
  '气氣 咏詠 唤喚 兽獸 精精 类類 僵僵 尸屍 佣傭 驯馴 剂劑 艺藝 演演 导導 戏戲 警警 辈輩 染染 侣侶 亲親 ' +
  '敌敵 爷爺 阁閣 狮獅 鹰鷹 鹤鶴 鸦鴉 鸽鴿 蝴蝴 蜂蜂 龟龜 虾蝦 鲸鯨 鲨鯊 鹅鵝 职職 义義 摇搖 滚滾 锯鋸 ' +
  '关關 于于 变變 莱萊 这這 开開 贼賊 监監 狱獄 胆膽 党黨 饭飯 拓拓 叹嘆 让讓 为為 仅僅 众眾 优優 伤傷 ' +
  '伪偽 传傳 伦倫 侠俠 侦偵 侧側 侨僑 俩倆 倾傾 假假 偿償 储儲 儿兒 党黨 兴興 养養 内內 册冊 决決 况況 ' +
  '净淨 冻凍 凉涼 凛凜 几幾 凤鳳 凭憑 击擊 划劃 刘劉 则則 刚剛 创創 删刪 别別 利利 刮刮 制製 刷刷 刺刺 ' +
  '刻刻 剂劑 剑劍 剧劇 劝勸 办辦 务務 动動 励勵 劲勁 劳勞 势勢 勋勳 匀勻 化化 医醫 华華 协協 单單 卖賣 ' +
  '卤鹵 卫衛 却卻 卷捲 厂廠 厅廳 历歷 厉厲 压壓 厌厭 厕廁 厢廂 厦廈 厨廚 县縣 参參 变變 叙敘 叠疊 只隻 ' +
  '叶葉 号號 叹嘆 叽嘰 吓嚇 吕呂 吗嗎 吨噸 听聽 启啟 吴吳 呐吶 员員 呜嗚 咏詠 咙嚨 哑啞 哔嗶 哟喲 唤喚 ' +
  '啸嘯 喷噴 喻喻 嘘噓 嘱囑 器器 噪噪 严嚴 围圍 园園 圆圓 图圖 团團 圣聖 场場 坏壞 块塊 坚堅 坛壇 坝壩 ' +
  '坞塢 坟墳 坠墜 垄壟 垒壘 垦墾 垫墊 报報 执執 扫掃 扬揚 护護 报報 拟擬 拥擁 择擇 挂掛 挡擋 挣掙 挤擠 ' +
  '挥揮 损損 换換 据據 捷捷 掌掌 排排 探探 接接 控控 推推 掩掩 措措 掰掰 掷擲 揉揉 提提 插插 握握 搜搜 ' +
  '搞搞 搬搬 搭搭 携攜 摄攝 摆擺 摇搖 摊攤 摘摘 摩摩 摸摸 撑撐 撒撒 撕撕 撞撞 撤撤 播播 操操 擦擦 攀攀'
).split(/\s+/);

const S2T_MAP = new Map();
for (const pair of ANIME_S2T_ENTRIES) {
  if (pair.length === 2 && pair[0] !== pair[1] && !S2T_MAP.has(pair[0])) {
    S2T_MAP.set(pair[0], pair[1]);
  }
}

export function toTraditionalAnimeText(input = '') {
  let out = '';
  for (const ch of String(input || '')) {
    out += S2T_MAP.get(ch) || ch;
  }
  return out;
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
    { id: 'd6', time: 4.0, mode: 'bottom', color: '#ffd666', text: '提示：正式番剧默认大陆优先匹配 B站 → Animeko 公益库 → 腾讯视频 → 爱奇艺（可在设置切换「仅大陆弹幕」）', source: 'demo' },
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
  const bangumiBase = (config.bangumiBaseUrl || process.env.BANGUMI_API_BASE || 'https://api.bgm.tv').replace(/\/$/, '');
  const bangumiUserAgent = config.bangumiUserAgent || DEFAULT_USER_AGENT;
  const biliApiBase = (config.bilibiliApiBase || process.env.BILIBILI_API_BASE || 'https://api.bilibili.com').replace(/\/$/, '');
  const biliCommentBase = (config.bilibiliCommentBase || process.env.BILIBILI_COMMENT_BASE || 'https://comment.bilibili.com').replace(/\/$/, '');
  const biliWebBase = (config.bilibiliWebBase || 'https://www.bilibili.com').replace(/\/$/, '');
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
  const tencentSearchBase = (
    config.tencentSearchBase ||
    'https://pbaccess.video.qq.com/trpc.videosearch.mobile_search.MultiTerminalSearch/MbSearch'
  ).replace(/\/$/, '');
  const tencentEpisodesBase = (
    config.tencentEpisodesBase ||
    'https://pbaccess.video.qq.com/trpc.universal_backend_service.page_server_rpc.PageServer/GetPageData'
  ).replace(/\/$/, '');
  const tencentDanmakuBase = (config.tencentDanmakuBase || 'https://dm.video.qq.com/barrage').replace(/\/$/, '');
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
  const bahamutApiBase = (config.bahamutApiBase || process.env.BAHAMUT_API_BASE || 'https://api.gamer.com.tw').replace(/\/$/, '');
  const bahamutWebBase = (config.bahamutWebBase || process.env.BAHAMUT_WEB_BASE || 'https://ani.gamer.com.tw').replace(/\/$/, '');

  let cachedBuvidCookie = '';
  let cachedBuvidExpires = 0;
  let cachedWbiKeys = null;
  let cachedWbiExpires = 0;

  function getCredentials() {
    const settings = store.getSettings();
    let baseUrl = (settings.dandanplayBaseUrl || config.dandanplayBaseUrl || 'https://api.dandanplay.net').trim();
    baseUrl = baseUrl.replace(/\/api\/v2\/?$/i, '').replace(/\/$/, '');
    const appId = (settings.dandanplayAppId || config.envDandanplayAppId || '').trim();
    const appSecret = (settings.dandanplayAppSecret || config.envDandanplayAppSecret || '').trim();
    const isOfficialHost = /api\.dandanplay\.net/i.test(baseUrl);
    const provider = settings.danmakuProvider || 'auto'; // 'auto' | 'mainland' | 'bilibili' | 'animeko' | 'tencent' | 'iqiyi' | 'gamer' | 'dandanplay'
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

  // ---- Zero-Config Public Bilibili Bangumi Danmaku Engine (WBI + Cookie Jar + Protobuf seg.so) ----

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
        const spi = await spiResp.json().catch(() => null);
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
    const data = await resp.json();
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
      const err = new Error(`B站接口返回 HTTP ${resp.status}`);
      err.httpStatus = resp.status;
      throw err;
    }
    const data = await resp.json();
    if (data && data.code !== undefined && data.code !== 0) {
      const err = new Error(data.message || `B站接口错误码 ${data.code}`);
      err.biliCode = Number(data.code);
      throw err;
    }
    if (data?.data?.v_voucher) {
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

  // ---- Zero-Config Bahamut Animation Crazy (巴哈姆特动画疯) Danmaku Engine ----

  const BAHAMUT_MOBILE_UA = 'Anime/2.29.2 (7N5749MM3F.tw.com.gamer.anime; build:972; iOS 26.0.0) Alamofire/5.6.4';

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
        const json = await resp.json().catch(() => null);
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

  // ---- Zero-Config Animeko Public Danmaku Library (大陆公益弹幕库，Bangumi ID 精确匹配) ----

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
      const data = await resp.json();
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
          const sub = await subResp.json().catch(() => null);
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
    const data = await resp.json();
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
        const json = await resp.json();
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

  // ---- Zero-Config Tencent Video (腾讯视频) Mainland Danmaku Engine ----

  const TENCENT_ID_RE = /^[A-Za-z0-9_=-]{1,128}$/;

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

  // ---- Zero-Config iQIYI (爱奇艺) Mainland Danmaku Engine (.br 60s XML + Protobuf) ----

  const IQIYI_PAGE_ID_RE = /v_([A-Za-z0-9]+)\.html/i;
  const IQIYI_TVID_RE = /(?:[?;&]|^)tvid=(\d+)/i;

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

  /**
   * Resolves a pasted Bilibili / Bangumi(Animeko) / Tencent / iQIYI / Bahamut URL or ID directly to real danmaku!
   */
  async function loadFromBilibiliLink(input, episodeNumber = 1) {
    const raw = String(input || '').trim();
    if (!raw) throw new Error('请输入 B站 / bgm.tv / 腾讯视频 / 爱奇艺 / 巴哈姆特链接或 ID');

    // 0a. Bangumi / Animeko direct episode link: bgm.tv/ep/12345 or animeko:12345
    const bgmEpMatch =
      /(?:bgm\.tv|bangumi\.tv|chii\.in)\/ep\/(\d+)/i.exec(raw) ||
      /^animeko[:\s]+(\d+)$/i.exec(raw);
    if (bgmEpMatch) {
      const epId = Number(bgmEpMatch[1]);
      const loaded = await getAnimekoCommentsByEpId(epId);
      return {
        matched: true,
        source: 'animeko',
        provider: 'animeko',
        episodeId: epId,
        bgmEpId: epId,
        animeTitle: `Animeko 弹幕 #${epId}`,
        episodeTitle: `第 ${episodeNumber} 话`,
        count: loaded.count,
        comments: loaded.comments,
      };
    }

    // 0b. Bangumi / Animeko subject link: bgm.tv/subject/400602
    const bgmSubMatch = /(?:bgm\.tv|bangumi\.tv|chii\.in)\/subject\/(\d+)/i.exec(raw);
    if (bgmSubMatch) {
      const subjectId = Number(bgmSubMatch[1]);
      const season = await getAnimekoAnimeEpisodes(subjectId);
      if (!season || !season.episodes.length) throw new Error('未找到该 Bangumi 条目的剧集');
      const ep = pickEpisodeByNumber(season.episodes, episodeNumber, (e) => e.title);
      const loaded = await getAnimekoCommentsByEpId(ep.episodeId);
      return {
        matched: true,
        source: 'animeko',
        provider: 'animeko',
        remoteAnimeId: subjectId,
        episodeId: ep.episodeId,
        bgmEpId: ep.episodeId,
        animeTitle: season.animeTitle,
        episodeTitle: ep.episodeTitle,
        count: loaded.count,
        comments: loaded.comments,
      };
    }

    // 0c. Tencent Video direct links: v.qq.com/x/cover/{cid}/{vid}.html, v.qq.com/x/cover/{cid}.html, v.qq.com/x/page/{vid}.html, qq:{vid}
    const qqCoverVidMatch = /v\.qq\.com\/x\/cover\/([A-Za-z0-9]+)\/([A-Za-z0-9]+)\.html/i.exec(raw);
    if (qqCoverVidMatch) {
      const cid = qqCoverVidMatch[1];
      const vid = qqCoverVidMatch[2];
      const loaded = await getTencentCommentsByVid(vid);
      return {
        matched: true,
        source: 'tencent',
        provider: 'tencent',
        remoteAnimeId: cid,
        vid,
        episodeId: vid,
        animeTitle: `腾讯视频 #${cid}`,
        episodeTitle: `第 ${episodeNumber} 话`,
        count: loaded.count,
        comments: loaded.comments,
      };
    }

    const qqCoverOnlyMatch = /v\.qq\.com\/x\/cover\/([A-Za-z0-9]+)\.html/i.exec(raw);
    if (qqCoverOnlyMatch) {
      const cid = qqCoverOnlyMatch[1];
      const season = await getTencentAnimeEpisodes(cid);
      if (!season || !season.episodes.length) throw new Error('未找到该腾讯视频专辑的剧集');
      const ep = pickEpisodeByNumber(season.episodes, episodeNumber, (e) => e.title);
      const loaded = await getTencentCommentsByVid(ep.vid);
      return {
        matched: true,
        source: 'tencent',
        provider: 'tencent',
        remoteAnimeId: cid,
        vid: ep.vid,
        episodeId: ep.vid,
        animeTitle: season.animeTitle,
        episodeTitle: ep.episodeTitle,
        count: loaded.count,
        comments: loaded.comments,
      };
    }

    const qqVidMatch =
      /v\.qq\.com\/x\/page\/([A-Za-z0-9]+)\.html/i.exec(raw) ||
      /(?:m\.)?v\.qq\.com\/[^#\s]*[?&]vid=([A-Za-z0-9]+)/i.exec(raw) ||
      /^(?:qq|tencent)[:\s]+([A-Za-z0-9_=-]+)$/i.exec(raw);
    if (qqVidMatch) {
      const vid = qqVidMatch[1];
      const loaded = await getTencentCommentsByVid(vid);
      return {
        matched: true,
        source: 'tencent',
        provider: 'tencent',
        vid,
        episodeId: vid,
        animeTitle: `腾讯视频 #${vid}`,
        episodeTitle: `第 ${episodeNumber} 话`,
        count: loaded.count,
        comments: loaded.comments,
      };
    }

    // 0d. iQIYI direct links: iqiyi.com/v_{id}.html or iqiyi:{id}
    const iqiyiMatch =
      /iqiyi\.com\/v_([A-Za-z0-9]+)\.html/i.exec(raw) ||
      /^iqiyi[:\s]+([A-Za-z0-9_]+)$/i.exec(raw);
    if (iqiyiMatch) {
      const vid = iqiyiMatch[1];
      const loaded = await getIqiyiCommentsByVid(vid);
      return {
        matched: true,
        source: 'iqiyi',
        provider: 'iqiyi',
        remoteAnimeId: vid,
        tvid: loaded.tvid,
        episodeId: vid,
        animeTitle: `爱奇艺 #${vid}`,
        episodeTitle: `第 ${episodeNumber} 话`,
        count: loaded.count,
        comments: loaded.comments,
      };
    }

    // 0e. Bahamut Animation Crazy link: ani.gamer.com.tw/animeVideo.php?sn=... or animeRef.php?sn=... or gamer:12345
    const gamerRefMatch = /ani\.gamer\.com\.tw\/animeRef\.php\?[^#\s]*\bsn=(\d+)/i.exec(raw);
    if (gamerRefMatch) {
      const season = await getBahamutAnimeEpisodes(Number(gamerRefMatch[1]), { isRef: true });
      if (!season || !season.episodes.length) throw new Error('未找到该巴哈姆特番剧的剧集');
      const ep = pickEpisodeByNumber(season.episodes, episodeNumber, (e) => e.title);
      const loaded = await getBahamutCommentsBySn(ep.sn);
      return {
        matched: true,
        source: 'gamer',
        provider: 'gamer',
        remoteAnimeId: season.videoSn || season.animeId,
        cid: ep.sn,
        sn: ep.sn,
        episodeId: ep.sn,
        animeTitle: season.animeTitle,
        episodeTitle: ep.episodeTitle,
        count: loaded.count,
        comments: loaded.comments,
      };
    }

    const gamerVidMatch =
      /ani\.gamer\.com\.tw\/animeVideo\.php\?[^#\s]*\bsn=(\d+)/i.exec(raw) ||
      /^gamer[:\s]+(\d+)$/i.exec(raw) ||
      /^sn[=:\s]?(\d+)$/i.exec(raw);
    if (gamerVidMatch) {
      const videoSn = Number(gamerVidMatch[1]);
      const loaded = await getBahamutCommentsBySn(videoSn);
      let animeTitle = `巴哈姆特动画 #${videoSn}`;
      let episodeTitle = `第 ${episodeNumber} 话`;
      let remoteAnimeId = videoSn;
      try {
        const info = await getBahamutAnimeEpisodes(videoSn, { isRef: false });
        if (info) {
          animeTitle = info.animeTitle || animeTitle;
          remoteAnimeId = info.videoSn || info.animeId || videoSn;
          const hitEp = info.episodes.find((e) => Number(e.sn) === videoSn);
          if (hitEp) episodeTitle = hitEp.episodeTitle;
        }
      } catch {
        // comments already loaded successfully
      }
      return {
        matched: true,
        source: 'gamer',
        provider: 'gamer',
        remoteAnimeId,
        cid: videoSn,
        sn: videoSn,
        episodeId: videoSn,
        animeTitle,
        episodeTitle,
        count: loaded.count,
        comments: loaded.comments,
      };
    }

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
        provider: 'bilibili',
        seasonId: Number(res.season_id || 0) || null,
        remoteAnimeId: Number(res.season_id || 0) || null,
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
        provider: 'bilibili',
        seasonId: season.seasonId,
        remoteAnimeId: season.seasonId,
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
        provider: 'bilibili',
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
        provider: 'bilibili',
        cid: Number(raw),
        episodeId: Number(raw),
        animeTitle: `B站弹幕 #${raw}`,
        episodeTitle: `第 ${episodeNumber} 话`,
        count: loaded.count,
        comments: loaded.comments,
      };
    }

    throw new Error('未能识别链接格式（支持 B站 BV/ep/ss/cid、bgm.tv、v.qq.com、iqiyi.com 或 巴哈姆特链接）');
  }

  // ---- Unified Search & Auto-Match Orchestrator ----

  async function loadCommentsByProvider(providerName, targetId) {
    if (providerName === 'bilibili') return getBilibiliCommentsByCid(targetId);
    if (providerName === 'animeko') return getAnimekoCommentsByEpId(targetId);
    if (providerName === 'tencent') return getTencentCommentsByVid(targetId);
    if (providerName === 'iqiyi') return getIqiyiCommentsByVid(targetId);
    if (providerName === 'gamer') return getBahamutCommentsBySn(targetId);
    return getDandanComments(targetId);
  }

  async function searchAllProviders(keyword, episodeNumber = '') {
    const q = String(keyword || '').trim();
    if (!q) return { animes: [], errors: [] };

    const { provider, dandanConfigured } = getCredentials();
    const includeAll = provider === 'auto';
    const includeMainland = provider === 'auto' || provider === 'mainland';
    const tasks = [];

    if ((includeMainland || provider === 'dandanplay') && dandanConfigured) {
      tasks.push(
        searchDandanEpisodes(q, episodeNumber)
          .then((r) => ({ ok: true, animes: r.animes || [] }))
          .catch((e) => ({ ok: false, error: `弹弹play: ${e.message}`, animes: [] }))
      );
    }

    if (includeMainland || provider === 'bilibili') {
      tasks.push(
        searchBilibiliBangumi(q)
          .then((r) => ({ ok: true, animes: r.animes || [] }))
          .catch((e) => ({ ok: false, error: `B站(WBI): ${e.message}`, animes: [] }))
      );
    }

    if (includeMainland || provider === 'animeko') {
      tasks.push(
        searchAnimekoAnime(q)
          .then((r) => ({ ok: true, animes: r.animes || [] }))
          .catch((e) => ({ ok: false, error: `Animeko 公益库: ${e.message}`, animes: [] }))
      );
    }

    if (includeMainland || provider === 'tencent') {
      tasks.push(
        searchTencentAnime(q)
          .then((r) => ({ ok: true, animes: r.animes || [] }))
          .catch((e) => ({ ok: false, error: `腾讯视频: ${e.message}`, animes: [] }))
      );
    }

    if (includeMainland || provider === 'iqiyi') {
      tasks.push(
        searchIqiyiAnime(q)
          .then((r) => ({ ok: true, animes: r.animes || [] }))
          .catch((e) => ({ ok: false, error: `爱奇艺: ${e.message}`, animes: [] }))
      );
    }

    if (includeAll || provider === 'gamer') {
      tasks.push(
        searchBahamutAnime(q)
          .then((r) => ({ ok: true, animes: r.animes || [] }))
          .catch((e) => ({ ok: false, error: `巴哈姆特动画疯: ${e.message}`, animes: [] }))
      );
    }

    if (tasks.length === 0) {
      return {
        animes: [],
        errors: ['未配置弹弹play AppId / AppSecret，请在设置中填写凭证或将弹幕模式设为「智能自动 / 仅大陆弹幕」'],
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

  async function getAnimeEpisodes(remoteAnimeId, provider = 'dandanplay') {
    if (provider === 'bilibili') {
      const season = await getBilibiliSeasonEpisodes(remoteAnimeId);
      if (!season) throw new Error('未能获取该 B站季度剧集列表');
      return season;
    }
    if (provider === 'animeko') {
      const season = await getAnimekoAnimeEpisodes(remoteAnimeId);
      if (!season) throw new Error('未能获取该 Animeko / Bangumi 剧集列表');
      return season;
    }
    if (provider === 'tencent') {
      const season = await getTencentAnimeEpisodes(remoteAnimeId);
      if (!season) throw new Error('未能获取该腾讯视频剧集列表');
      return season;
    }
    if (provider === 'iqiyi') {
      const season = await getIqiyiAnimeEpisodes(remoteAnimeId);
      if (!season) throw new Error('未能获取该爱奇艺剧集列表');
      return season;
    }
    if (provider === 'gamer') {
      const season = await getBahamutAnimeEpisodes(remoteAnimeId, { isRef: false });
      if (!season) throw new Error('未能获取该巴哈姆特动画剧集列表');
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
    const diagnostics = [];

    // 1. Check persisted per-episode manual binding first (supports numeric AND alphanumeric IDs)
    if (animeId) {
      const binding = store.getDanmakuBinding(animeId, epNum);
      const hasBoundKey = Boolean(binding && (binding.episode_key || binding.dandan_episode_id));
      if (hasBoundKey) {
        try {
          const rawNum = Number(binding.dandan_episode_id || 0);
          const boundProvider = binding.provider || (rawNum < 0 ? 'bilibili' : 'dandanplay');
          const targetId =
            binding.episode_key && String(binding.episode_key).trim()
              ? String(binding.episode_key).trim()
              : String(Math.abs(rawNum));
          const loaded = await loadCommentsByProvider(boundProvider, targetId);
          const resolvedId = /^\d+$/.test(targetId) && ['bilibili', 'animeko', 'gamer', 'dandanplay'].includes(boundProvider)
            ? Number(targetId)
            : targetId;
          diagnostics.push({ provider: boundProvider, label: '单集绑定', ok: true, count: loaded.count, detail: '命中已保存单集绑定' });
          return {
            matched: true,
            mode: 'bound',
            episodeId: resolvedId,
            animeTitle: binding.anime_title || displayTitle,
            episodeTitle: binding.episode_title || `第 ${epNum} 话`,
            offsetSec: binding.offset_sec || 0,
            count: loaded.count,
            comments: loaded.comments,
            source: boundProvider,
            seriesBinding,
            diagnostics,
          };
        } catch (err) {
          diagnostics.push({ provider: binding.provider || 'bound', label: '单集绑定', ok: false, count: 0, detail: err.message });
        }
      }
    }

    // 2. Kazumi cross-episode sticky series binding: keep using the user's manually chosen season across episodes!
    if (seriesBinding && seriesBinding.remote_anime_id) {
      try {
        const targetEpNum = Math.max(1, epNum + Number(seriesBinding.episode_offset || 0));
        const season = await getAnimeEpisodes(String(seriesBinding.remote_anime_id), seriesBinding.provider);
        if (season && Array.isArray(season.episodes) && season.episodes.length > 0) {
          const picked = pickEpisodeByNumber(
            season.episodes,
            targetEpNum,
            (e) => e.title || e.episodeTitle || ''
          );
          if (picked) {
            const p = seriesBinding.provider;
            const targetId =
              p === 'bilibili'
                ? picked.cid || picked.episodeId
                : p === 'gamer'
                  ? picked.sn || picked.episodeId
                  : p === 'tencent'
                    ? picked.vid || picked.episodeId
                    : p === 'iqiyi'
                      ? picked.tvid || picked.episodeId
                      : picked.episodeId;
            const loaded = await loadCommentsByProvider(p, targetId);
            diagnostics.push({ provider: p, label: '跨集固定', ok: true, count: loaded.count, detail: `已沿用「${season.animeTitle}」` });
            return {
              matched: true,
              mode: 'series-bound',
              episodeId: targetId,
              cid: p === 'bilibili' ? targetId : undefined,
              sn: p === 'gamer' ? targetId : undefined,
              vid: p === 'tencent' ? targetId : undefined,
              tvid: p === 'iqiyi' ? loaded.tvid || targetId : undefined,
              animeTitle: season.animeTitle || seriesBinding.anime_title || displayTitle,
              episodeTitle: picked.episodeTitle || `第 ${epNum} 话`,
              offsetSec: 0,
              count: loaded.count,
              comments: loaded.comments,
              source: p,
              seriesBinding,
              diagnostics,
            };
          }
        }
      } catch (err) {
        diagnostics.push({ provider: seriesBinding.provider, label: '跨集固定', ok: false, count: 0, detail: err.message });
      }
    }

    const errors = [];
    let needsCredentials = false;

    // 3. Mainland-first provider order (all mainland sources run BEFORE Taiwan Bahamut; 'mainland' excludes Bahamut completely)
    const singleProviders = new Set(['bilibili', 'animeko', 'tencent', 'iqiyi', 'gamer', 'dandanplay']);
    const order = singleProviders.has(provider)
      ? [provider]
      : provider === 'mainland'
        ? dandanConfigured
          ? ['dandanplay', 'bilibili', 'animeko', 'tencent', 'iqiyi']
          : ['bilibili', 'animeko', 'tencent', 'iqiyi']
        : dandanConfigured
          ? ['dandanplay', 'bilibili', 'animeko', 'tencent', 'iqiyi', 'gamer']
          : ['bilibili', 'animeko', 'tencent', 'iqiyi', 'gamer', 'dandanplay'];

    for (const p of order) {
      if (p === 'dandanplay') {
        if (!dandanConfigured) {
          needsCredentials = true;
          diagnostics.push({ provider: 'dandanplay', label: '弹弹play', ok: false, count: 0, detail: '未配置 AppId/AppSecret（可选）' });
          continue;
        }
        try {
          const hit = await tryAutoMatchDandan({ animeId, title, titleCn, epNum, displayTitle });
          if (hit) {
            if (provider === 'mainland') {
              const mainlandOnly = (hit.comments || []).filter((c) => c.originPlatform !== 'gamer');
              if (mainlandOnly.length > 0) {
                hit.comments = mainlandOnly;
                hit.count = mainlandOnly.length;
              }
            }
            diagnostics.push({ provider: 'dandanplay', label: '弹弹play', ok: true, count: hit.count, detail: `命中《${hit.animeTitle}》` });
            return { ...hit, seriesBinding, diagnostics };
          }
          diagnostics.push({ provider: 'dandanplay', label: '弹弹play', ok: false, count: 0, detail: '未找到同名番剧' });
        } catch (err) {
          errors.push(`弹弹play: ${err.message}`);
          diagnostics.push({ provider: 'dandanplay', label: '弹弹play', ok: false, count: 0, detail: err.message });
          if (err.code === 'MISSING_CREDENTIALS') needsCredentials = true;
        }
      } else if (p === 'bilibili') {
        try {
          const hit = await tryAutoMatchBilibili({ title, titleCn, epNum, displayTitle });
          if (hit) {
            diagnostics.push({ provider: 'bilibili', label: 'B站(WBI)', ok: true, count: hit.count, detail: `命中《${hit.animeTitle}》` });
            return { ...hit, seriesBinding, diagnostics };
          }
          diagnostics.push({ provider: 'bilibili', label: 'B站(WBI)', ok: false, count: 0, detail: '未检索到对应正版番剧或本集弹幕为空' });
        } catch (err) {
          errors.push(`B站(WBI): ${err.message}`);
          diagnostics.push({ provider: 'bilibili', label: 'B站(WBI)', ok: false, count: 0, detail: err.message });
        }
      } else if (p === 'animeko') {
        try {
          const hit = await tryAutoMatchAnimeko({ animeId, title, titleCn, epNum, displayTitle });
          if (hit) {
            diagnostics.push({ provider: 'animeko', label: 'Animeko 大陆公益库', ok: true, count: hit.count, detail: `命中《${hit.animeTitle}》` });
            return { ...hit, seriesBinding, diagnostics };
          }
          diagnostics.push({ provider: 'animeko', label: 'Animeko 大陆公益库', ok: false, count: 0, detail: '该集在 Animeko 公益库暂无弹幕' });
        } catch (err) {
          errors.push(`Animeko: ${err.message}`);
          diagnostics.push({ provider: 'animeko', label: 'Animeko 大陆公益库', ok: false, count: 0, detail: err.message });
        }
      } else if (p === 'tencent') {
        try {
          const hit = await tryAutoMatchTencent({ title, titleCn, epNum, displayTitle });
          if (hit) {
            diagnostics.push({ provider: 'tencent', label: '腾讯视频', ok: true, count: hit.count, detail: `命中《${hit.animeTitle}》` });
            return { ...hit, seriesBinding, diagnostics };
          }
          diagnostics.push({ provider: 'tencent', label: '腾讯视频', ok: false, count: 0, detail: '未检索到对应作品或本集弹幕为空' });
        } catch (err) {
          errors.push(`腾讯视频: ${err.message}`);
          diagnostics.push({ provider: 'tencent', label: '腾讯视频', ok: false, count: 0, detail: err.message });
        }
      } else if (p === 'iqiyi') {
        try {
          const hit = await tryAutoMatchIqiyi({ title, titleCn, epNum, displayTitle });
          if (hit) {
            diagnostics.push({ provider: 'iqiyi', label: '爱奇艺', ok: true, count: hit.count, detail: `命中《${hit.animeTitle}》` });
            return { ...hit, seriesBinding, diagnostics };
          }
          diagnostics.push({ provider: 'iqiyi', label: '爱奇艺', ok: false, count: 0, detail: '未检索到对应作品或本集弹幕为空' });
        } catch (err) {
          errors.push(`爱奇艺: ${err.message}`);
          diagnostics.push({ provider: 'iqiyi', label: '爱奇艺', ok: false, count: 0, detail: err.message });
        }
      } else if (p === 'gamer') {
        try {
          const hit = await tryAutoMatchBahamut({ title, titleCn, epNum, displayTitle });
          if (hit) {
            diagnostics.push({ provider: 'gamer', label: '巴哈姆特动画疯', ok: true, count: hit.count, detail: `命中《${hit.animeTitle}》` });
            return { ...hit, seriesBinding, diagnostics };
          }
          diagnostics.push({ provider: 'gamer', label: '巴哈姆特动画疯', ok: false, count: 0, detail: '未检索到对应作品或本集弹幕为空' });
        } catch (err) {
          errors.push(`巴哈姆特动画疯: ${err.message}`);
          diagnostics.push({ provider: 'gamer', label: '巴哈姆特动画疯', ok: false, count: 0, detail: err.message });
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
        diagnostics,
      };
    }

    return {
      matched: false,
      mode: 'empty',
      needsCredentials,
      error: errors.join('；') || '未自动匹配到对应弹幕库，请在右侧「弹幕」面板手动搜索或粘贴 B站/bgm.tv/腾讯/爱奇艺链接',
      episodeId: null,
      animeTitle: displayTitle,
      episodeTitle: `第 ${epNum} 话`,
      offsetSec: 0,
      count: 0,
      comments: [],
      source: 'none',
      seriesBinding,
      diagnostics,
    };
  }

  async function testConnection() {
    const start = Date.now();
    const { provider, dandanConfigured } = getCredentials();
    const includeAll = provider === 'auto';
    const includeMainland = provider === 'auto' || provider === 'mainland';
    const tasks = [];

    if (includeMainland || provider === 'bilibili') {
      tasks.push(
        searchBilibiliBangumi('葬送的芙莉莲')
          .then((res) => {
            const n = (res.animes || []).length;
            return {
              provider: 'bilibili',
              ok: n > 0,
              message: n > 0 ? `B站(WBI) 可用（匹配 ${n} 部）` : 'B站(WBI) 无结果',
            };
          })
          .catch((err) => ({ provider: 'bilibili', ok: false, message: `B站(WBI) 失败：${err.message}` }))
      );
    }

    if (includeMainland || provider === 'animeko') {
      tasks.push(
        (async () => {
          const res = await searchAnimekoAnime('葬送的芙莉莲');
          const firstEp = res.animes?.[0]?.episodes?.[0];
          if (!firstEp) {
            return { provider: 'animeko', ok: false, message: 'Animeko 公益库无 Bangumi 搜索结果' };
          }
          const loaded = await getAnimekoCommentsByEpId(firstEp.episodeId);
          return {
            provider: 'animeko',
            ok: true,
            message: `Animeko 公益库可用（测试拉取 ${loaded.count} 条）`,
          };
        })().catch((err) => ({ provider: 'animeko', ok: false, message: `Animeko 公益库失败：${err.message}` }))
      );
    }

    if (includeMainland || provider === 'tencent') {
      tasks.push(
        searchTencentAnime('斗罗大陆')
          .then((res) => {
            const n = (res.animes || []).length;
            return {
              provider: 'tencent',
              ok: n > 0,
              message: n > 0 ? `腾讯视频可用（匹配 ${n} 部）` : '腾讯视频无结果',
            };
          })
          .catch((err) => ({ provider: 'tencent', ok: false, message: `腾讯视频失败：${err.message}` }))
      );
    }

    if (includeMainland || provider === 'iqiyi') {
      tasks.push(
        searchIqiyiAnime('名侦探柯南')
          .then((res) => {
            const n = (res.animes || []).length;
            return {
              provider: 'iqiyi',
              ok: n > 0,
              message: n > 0 ? `爱奇艺可用（匹配 ${n} 部）` : '爱奇艺无结果',
            };
          })
          .catch((err) => ({ provider: 'iqiyi', ok: false, message: `爱奇艺失败：${err.message}` }))
      );
    }

    if (includeAll || provider === 'gamer') {
      tasks.push(
        searchBahamutAnime('葬送的芙莉莲')
          .then((res) => {
            const n = (res.animes || []).length;
            return {
              provider: 'gamer',
              ok: n > 0,
              message: n > 0 ? `巴哈姆特动画疯可用（匹配 ${n} 部）` : '巴哈姆特动画疯无结果',
            };
          })
          .catch((err) => ({ provider: 'gamer', ok: false, message: `巴哈姆特动画疯失败：${err.message}` }))
      );
    }

    if (provider === 'dandanplay' || (includeMainland && dandanConfigured)) {
      tasks.push(
        searchDandanEpisodes('葬送的芙莉莲', 1)
          .then((res) => {
            const n = (res.animes || []).length;
            return {
              provider: 'dandanplay',
              ok: true,
              message: `弹弹play 可用（匹配 ${n} 部）`,
            };
          })
          .catch((err) => ({
            provider: 'dandanplay',
            ok: false,
            needsCredentials: err.code === 'MISSING_CREDENTIALS',
            message: `弹弹play 失败：${err.message}`,
          }))
      );
    }

    const checks = await Promise.all(tasks);
    const anyOk = checks.some((c) => c.ok);
    const needsCredentials = checks.some((c) => c.needsCredentials);
    return {
      ok: anyOk,
      latencyMs: Date.now() - start,
      provider,
      needsCredentials,
      checks,
      message: checks.map((c) => c.message).join(' ｜ ') || '未启用可用弹幕源',
    };
  }

  return {
    generateSignature: generateDandanSignature,
    searchEpisodes: searchAllProviders,
    getAnimeEpisodes,
    getComments: getDandanComments,
    getBilibiliCommentsByCid,
    getAnimekoCommentsByEpId,
    getTencentCommentsByVid,
    getIqiyiCommentsByVid,
    getBahamutCommentsBySn,
    loadFromBilibiliLink,
    loadFromDirectLink: loadFromBilibiliLink,
    matchAndLoad,
    parseBilibiliXml,
    parseBilibiliProtobufSeg,
    parseBahamutComments,
    parseAnimekoComments,
    parseTencentComments,
    parseIqiyiXml,
    parseIqiyiProto,
    decodeBilibiliXmlBuffer,
    decodeIqiyiSegmentBuffer,
    mergeDuplicateDanmaku,
    filterDanmakuComments,
    detectOriginPlatform,
    testConnection,
  };
}
