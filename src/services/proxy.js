import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { URL } from 'node:url';
import { DEFAULT_USER_AGENT, isHttpUrl, sanitizeHeaderMap, setCorsHeaders } from '../utils/http.js';

/**
 * Local Streaming Proxy & Image Proxy.
 *
 * Solves third-party video source CORS errors and Referer/Origin/User-Agent 403 anti-hotlinking,
 * supports byte-range seeking (206 Partial Content), and recursively rewrites HLS (.m3u8)
 * master playlists, media playlists, init maps (#EXT-X-MAP), encryption keys (#EXT-X-KEY),
 * alternate media renditions (#EXT-X-MEDIA), and media segments (.ts / .m4s / .mp4 / disguised).
 */
export function createProxyService() {
  const sessions = new Map();
  const MAX_SESSIONS = 300;
  const SESSION_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours

  function pruneSessions() {
    const now = Date.now();
    for (const [token, s] of sessions.entries()) {
      if (now - s.createdAt > SESSION_TTL_MS) {
        sessions.delete(token);
      }
    }
    while (sessions.size > MAX_SESSIONS) {
      const oldestKey = sessions.keys().next().value;
      sessions.delete(oldestKey);
    }
  }

  function registerSession({ url, headers = {}, type = 'auto', title = '' }) {
    if (!isHttpUrl(url)) {
      throw new Error('Invalid stream URL: must be http:// or https://');
    }
    pruneSessions();
    const cleanHeaders = sanitizeHeaderMap(headers);
    const keySeed = JSON.stringify({ url, cleanHeaders });
    const token = crypto.createHash('sha256').update(keySeed).digest('base64url').slice(0, 20);
    sessions.set(token, {
      token,
      url,
      headers: cleanHeaders,
      type,
      title,
      createdAt: Date.now(),
    });
    const isHls = type === 'hls' || /\.m3u8(?:$|\?)/i.test(url);
    const suffix = isHls ? 'playlist.m3u8' : 'stream.mp4';
    return {
      token,
      proxyPath: `/api/proxy/stream/${token}/${suffix}`,
      isHls,
    };
  }

  function getSession(token) {
    const s = sessions.get(token);
    if (!s) return null;
    if (Date.now() - s.createdAt > SESSION_TTL_MS) {
      sessions.delete(token);
      return null;
    }
    return s;
  }

  /**
   * Rewrites every URI inside an HLS (.m3u8) playlist so all sub-playlists,
   * encryption keys, fMP4 init maps, and segments flow through our local proxy.
   */
  function rewriteM3u8(content, baseUpstreamUrl, proxyBasePath) {
    const resolveAndWrap = (rawUri) => {
      const trimmed = rawUri.trim();
      if (!trimmed) return rawUri;
      let absUrl;
      try {
        absUrl = new URL(trimmed, baseUpstreamUrl).toString();
      } catch {
        return rawUri;
      }
      return `${proxyBasePath}?u=${encodeURIComponent(absUrl)}`;
    };

    const lines = content.split(/\r?\n/);
    const out = lines.map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;

      // Tags containing URI="..." (EXT-X-KEY, EXT-X-MAP, EXT-X-MEDIA, EXT-X-I-FRAME-STREAM-INF, etc.)
      if (trimmed.startsWith('#')) {
        if (/URI="[^"]+"/i.test(trimmed)) {
          return trimmed.replace(/URI="([^"]+)"/gi, (_, uri) => `URI="${resolveAndWrap(uri)}"`);
        }
        return line;
      }

      // Non-comment line is a segment or variant playlist URI
      return resolveAndWrap(trimmed);
    });

    return out.join('\n');
  }

  function requestUpstream(targetUrl, method, headers, redirectCount = 0) {
    return new Promise((resolve, reject) => {
      if (redirectCount > 6) {
        reject(new Error('Too many redirects from upstream'));
        return;
      }

      const parsed = new URL(targetUrl);
      const client = parsed.protocol === 'https:' ? https : http;

      const req = client.request(
        parsed,
        {
          method: method === 'HEAD' ? 'HEAD' : 'GET',
          headers,
          timeout: 15000,
        },
        (upRes) => {
          const status = upRes.statusCode || 502;
          if ([301, 302, 303, 307, 308].includes(status) && upRes.headers.location) {
            upRes.resume();
            const nextUrl = new URL(upRes.headers.location, targetUrl).toString();
            requestUpstream(nextUrl, method, headers, redirectCount + 1).then(resolve, reject);
            return;
          }
          resolve({ upRes, finalUrl: targetUrl });
        }
      );

      req.on('timeout', () => {
        req.destroy(new Error('Upstream request timeout'));
      });
      req.on('error', reject);
      req.end();
    });
  }

  function buildUpstreamHeaders(sessionHeaders, reqHeaders) {
    const out = {
      'User-Agent': DEFAULT_USER_AGENT,
      Accept: '*/*',
      'Accept-Encoding': 'identity',
      ...sessionHeaders,
    };

    // Pass through Range header for accurate seeking
    if (reqHeaders.range) {
      out.Range = reqHeaders.range;
    }

    // Ensure Referer/Origin case consistency and strip browser host headers
    delete out.Host;
    delete out.host;
    return out;
  }

  async function handleStreamProxy(req, res, urlObj) {
    setCorsHeaders(res);
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    // Path shape: /api/proxy/stream/:token/:filename?u=<optional override segment URL>
    const parts = urlObj.pathname.split('/').filter(Boolean);
    const token = parts[3];
    const session = getSession(token);
    if (!session) {
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Proxy stream session expired or not found' }));
      return;
    }

    const overrideUrl = urlObj.searchParams.get('u');
    const targetUrl = overrideUrl || session.url;
    if (!isHttpUrl(targetUrl)) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Invalid target stream URL' }));
      return;
    }

    const upstreamHeaders = buildUpstreamHeaders(session.headers, req.headers);

    try {
      const { upRes, finalUrl } = await requestUpstream(targetUrl, req.method, upstreamHeaders);
      const status = upRes.statusCode || 502;
      const contentType = String(upRes.headers['content-type'] || '');
      const looksLikeM3u8 =
        /mpegurl|m3u8/i.test(contentType) ||
        /\.m3u8(?:$|\?)/i.test(finalUrl) ||
        (session.type === 'hls' && !overrideUrl);

      if (looksLikeM3u8 && status >= 200 && status < 300 && req.method !== 'HEAD') {
        const chunks = [];
        let total = 0;
        for await (const chunk of upRes) {
          total += chunk.length;
          if (total > 8 * 1024 * 1024) {
            throw new Error('Playlist too large');
          }
          chunks.push(chunk);
        }
        const rawText = Buffer.concat(chunks).toString('utf8');
        if (rawText.trimStart().startsWith('#EXTM3U')) {
          const proxyBasePath = `/api/proxy/stream/${token}/asset`;
          const rewritten = rewriteM3u8(rawText, finalUrl, proxyBasePath);
          const buf = Buffer.from(rewritten, 'utf8');
          res.writeHead(200, {
            'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
            'Content-Length': buf.length,
            'Cache-Control': 'no-cache',
          });
          res.end(buf);
          return;
        }
        // Not actually an M3U8 payload — return raw bytes
        const rawBuf = Buffer.concat(chunks);
        res.writeHead(status, {
          'Content-Type': contentType || 'application/octet-stream',
          'Content-Length': rawBuf.length,
        });
        res.end(rawBuf);
        return;
      }

      // Stream binary media / segments directly with zero full-file buffering
      const responseHeaders = {
        'Content-Type': contentType || guessMediaMime(finalUrl),
        'Accept-Ranges': upRes.headers['accept-ranges'] || 'bytes',
        'Cache-Control': 'private, max-age=300',
      };
      if (upRes.headers['content-length']) {
        responseHeaders['Content-Length'] = upRes.headers['content-length'];
      }
      if (upRes.headers['content-range']) {
        responseHeaders['Content-Range'] = upRes.headers['content-range'];
      }

      res.writeHead(status, responseHeaders);
      if (req.method === 'HEAD') {
        upRes.resume();
        res.end();
        return;
      }

      req.on('close', () => {
        upRes.destroy();
      });
      upRes.pipe(res);
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'Upstream stream proxy failed', details: err.message }));
      } else {
        res.end();
      }
    }
  }

  async function handleImageProxy(req, res, urlObj) {
    setCorsHeaders(res);
    const targetUrl = urlObj.searchParams.get('url');
    if (!targetUrl || !isHttpUrl(targetUrl)) {
      res.writeHead(400, { 'Content-Type': 'text/plain' });
      res.end('Invalid image URL');
      return;
    }

    const referer = urlObj.searchParams.get('referer') || new URL(targetUrl).origin + '/';
    try {
      const { upRes } = await requestUpstream(targetUrl, 'GET', {
        'User-Agent': DEFAULT_USER_AGENT,
        Referer: referer,
        Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
      });
      const status = upRes.statusCode || 502;
      const headers = {
        'Content-Type': upRes.headers['content-type'] || 'image/jpeg',
        'Cache-Control': 'public, max-age=86400',
      };
      if (upRes.headers['content-length']) {
        headers['Content-Length'] = upRes.headers['content-length'];
      }
      res.writeHead(status, headers);
      upRes.pipe(res);
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'text/plain' });
        res.end(`Image proxy error: ${err.message}`);
      }
    }
  }

  return {
    registerSession,
    getSession,
    rewriteM3u8,
    handleStreamProxy,
    handleImageProxy,
  };
}

function guessMediaMime(urlStr) {
  const lower = urlStr.toLowerCase();
  if (lower.includes('.m3u8')) return 'application/vnd.apple.mpegurl';
  if (lower.includes('.mp4')) return 'video/mp4';
  if (lower.includes('.m4s')) return 'video/iso.segment';
  if (lower.includes('.ts')) return 'video/mp2t';
  if (lower.includes('.webm')) return 'video/webm';
  if (lower.includes('.mkv')) return 'video/x-matroska';
  return 'application/octet-stream';
}
