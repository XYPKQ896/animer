/**
 * Multi-Stage Play-Page Video Stream Sniffer.
 *
 * Used by Kazumi & HTML-rule adapters when an episode URL points to a web play page
 * instead of a direct .m3u8/.mp4 media URL.
 *
 * Stage A: Direct media URL check (.m3u8 / .mp4 / .webm / .mkv)
 * Stage B: Parse MacCMS `player_aaaa` / `player_data` JSON (with encrypt=1 unescape & encrypt=2 base64)
 * Stage C: Sniff JSON config / inline script media URLs & HTML5 <video>/<source> tags
 * Stage D: Follow embedded <iframe> player pages (up to 2 hops with Referer) and sniff inside
 */
import { sanitizeHeaderMap } from './http.js';

export function isDirectMediaUrl(url = '') {
  return /\.(?:m3u8|mp4|m4v|webm|mkv|flv|mov)(?:$|\?|#)/i.test(String(url));
}

export function guessStreamType(url = '') {
  const s = String(url || '');
  if (/\.m3u8(?:$|\?|#)/i.test(s) || /m3u8/i.test(s)) return 'hls';
  if (/\.(?:mp4|m4v|webm|mov)(?:$|\?|#)/i.test(s)) return 'mp4';
  return 'auto';
}

function safeDecodeUri(str) {
  try {
    return decodeURIComponent(str);
  } catch {
    return str;
  }
}

function decodePlayerUrl(rawUrl, encryptMode) {
  let u = String(rawUrl || '').replace(/\\\//g, '/').trim();
  if (!u) return '';
  const enc = Number(encryptMode || 0);
  if (enc === 1) {
    u = safeDecodeUri(u);
  } else if (enc === 2) {
    try {
      const b64 = Buffer.from(u, 'base64').toString('utf8');
      u = safeDecodeUri(b64);
    } catch {
      // keep raw
    }
  }
  return u;
}

function resolveMaybeRelative(candidate, baseUrl) {
  if (!candidate) return '';
  const cleaned = candidate.replace(/\\\//g, '/').trim();
  if (!cleaned || cleaned.startsWith('javascript:') || cleaned.startsWith('data:')) return '';
  try {
    return new URL(cleaned, baseUrl).toString();
  } catch {
    return '';
  }
}

function sniffFromHtml(html, pageUrl) {
  // 1. Standard MacCMS player_aaaa / player_data object
  const playerPatterns = [
    /(?:var\s+)?player_aaaa\s*=\s*(\{[\s\S]*?\})\s*(?:;|<\/script>)/i,
    /(?:var\s+)?player_data\s*=\s*(\{[\s\S]*?\})\s*(?:;|<\/script>)/i,
  ];
  for (const re of playerPatterns) {
    const m = re.exec(html);
    if (!m) continue;
    try {
      const parsed = JSON.parse(m[1]);
      const decoded = decodePlayerUrl(parsed.url, parsed.encrypt);
      if (decoded && isDirectMediaUrl(decoded)) {
        return { url: resolveMaybeRelative(decoded, pageUrl), source: 'player_aaaa' };
      }
      if (decoded && /^https?:\/\//i.test(decoded)) {
        return { iframeOrSubUrl: decoded, source: 'player_aaaa-sub' };
      }
    } catch {
      // Fallback regex inside player_aaaa block if non-strict JSON
      const urlHit = /"url"\s*:\s*"([^"]+)"/i.exec(m[1]);
      const encHit = /"encrypt"\s*:\s*(\d+)/i.exec(m[1]);
      if (urlHit) {
        const decoded = decodePlayerUrl(urlHit[1], encHit ? encHit[1] : 0);
        if (decoded && isDirectMediaUrl(decoded)) {
          return { url: resolveMaybeRelative(decoded, pageUrl), source: 'player_aaaa-regex' };
        }
      }
    }
  }

  // 2. Direct .m3u8 or .mp4 URL anywhere in scripts / attributes
  const mediaRegexes = [
    /(https?:\\?\/\\?\/[^"'\\\s<>]+\.m3u8(?:\?[^"'\\\s<>]*)?)/i,
    /(https?:\\?\/\\?\/[^"'\\\s<>]+\.mp4(?:\?[^"'\\\s<>]*)?)/i,
    /<(?:video|source)[^>]+src=["']([^"']+\.(?:m3u8|mp4)[^"']*)["']/i,
    /["'](?:url|videoUrl|playUrl|src|file)["']\s*:\s*["'](https?:\\?\/\\?\/[^"']+\.(?:m3u8|mp4)[^"']*)["']/i,
  ];
  for (const re of mediaRegexes) {
    const m = re.exec(html);
    if (m && m[1]) {
      const abs = resolveMaybeRelative(m[1], pageUrl);
      if (abs) return { url: abs, source: 'html-sniff' };
    }
  }

  // 3. Embedded <iframe> candidate (skip ad/tracker iframes)
  const iframeRegex = /<iframe[^>]+src=["']([^"']+)["'][^>]*>/gi;
  let im;
  while ((im = iframeRegex.exec(html)) !== null) {
    const cand = resolveMaybeRelative(im[1], pageUrl);
    if (!cand) continue;
    if (/(?:google|doubleclick|baidu|cnzz|analytics|ads)/i.test(cand)) continue;
    return { iframeOrSubUrl: cand, source: 'iframe' };
  }

  return null;
}

/**
 * @param {string} pageUrl
 * @param {any} ctx
 * @param {{ headers?: Record<string, any>, maxHops?: number }} [opts]
 */
export async function sniffStreamFromPlayPage(pageUrl, ctx, { headers = {}, maxHops = 2 } = {}) {
  if (isDirectMediaUrl(pageUrl)) {
    return {
      url: pageUrl,
      type: guessStreamType(pageUrl),
      headers: sanitizeHeaderMap(headers),
      sniffedBy: 'direct',
    };
  }

  let currentUrl = pageUrl;
  let currentReferer = headers.Referer || headers.referer || pageUrl;

  for (let hop = 0; hop <= maxHops; hop++) {
    const reqHeaders = sanitizeHeaderMap({
      ...headers,
      Referer: currentReferer,
    });
    const resp = await ctx.fetch(currentUrl, { headers: reqHeaders }, 10000);
    if (!resp.ok) {
      throw new Error(`播放页请求失败 (HTTP ${resp.status})`);
    }

    const ct = String(resp.headers.get('content-type') || '');
    if (/mpegurl|video\/|octet-stream/i.test(ct)) {
      return {
        url: currentUrl,
        type: /mpegurl/i.test(ct) ? 'hls' : guessStreamType(currentUrl),
        headers: reqHeaders,
        sniffedBy: 'content-type',
      };
    }

    const html = await resp.text();
    const hit = sniffFromHtml(html, currentUrl);
    if (hit?.url) {
      return {
        url: hit.url,
        type: guessStreamType(hit.url),
        headers: sanitizeHeaderMap({
          Referer: currentUrl,
          ...headers,
        }),
        sniffedBy: hit.source,
      };
    }
    if (hit?.iframeOrSubUrl && hop < maxHops) {
      currentReferer = currentUrl;
      currentUrl = hit.iframeOrSubUrl;
      continue;
    }
    break;
  }

  return {
    url: null,
    playPageUrl: pageUrl,
    needsWebviewSniff: true,
    headers: sanitizeHeaderMap({
      Referer: pageUrl,
      ...headers,
    }),
  };
}
