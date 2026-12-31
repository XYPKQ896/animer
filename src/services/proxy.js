import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { URL } from 'node:url';
import { DEFAULT_USER_AGENT, isHttpUrl, sanitizeHeaderMap, setCorsHeaders } from '../utils/http.js';
import { assertSafeUpstreamUrl, assertSafeUrlSync } from '../utils/ssrf.js';

/**
 * Local Streaming Proxy & Image Proxy.
 *
 * Solves third-party video source CORS errors and Referer/Origin/User-Agent 403 anti-hotlinking,
 * supports byte-range seeking (206 Partial Content), and recursively rewrites HLS (.m3u8)
 * master playlists, media playlists, init maps (#EXT-X-MAP), encryption keys (#EXT-X-KEY),
 * alternate media renditions (#EXT-X-MEDIA), and media segments (.ts / .m4s / .mp4 / disguised).
 */
export function createProxyService(config = {}, opts = {}) {
  const getDemoAllowedPrefixes =
    typeof opts.getDemoAllowedPrefixes === 'function' ? opts.getDemoAllowedPrefixes : () => [];
  const getSsrfOpts = () => ({
    allowPrivate: Boolean(config?.allowPrivateUpstream),
    allowedLocalPrefixes: getDemoAllowedPrefixes(),
  });
  const sessions = new Map();
  const MAX_SESSIONS = 300;
  const SESSION_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours

  // Shared HTTP/HTTPS Keep-Alive agents reduce TCP/TLS handshake latency across cover/media loads
  const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 16 });
  const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 16 });

  // Dedicated high-concurrency Keep-Alive agents for video streaming so cover images never contend with playback
  const mediaHttpAgent = new http.Agent({
    keepAlive: true,
    maxSockets: 24,
    maxFreeSockets: 12,
    keepAliveMsecs: 15000,
    scheduling: 'lifo',
  });
  const mediaHttpsAgent = new https.Agent({
    keepAlive: true,
    maxSockets: 24,
    maxFreeSockets: 12,
    keepAliveMsecs: 15000,
    scheduling: 'lifo',
  });

  // Bounded in-memory HLS segment LRU cache + progressive in-flight coalescing + lookahead prefetcher
  const segmentCache = new Map(); // `${token}|${absUrl}` -> { buf, contentType, cachedAt }
  const segmentInflight = new Map(); // `${token}|${absUrl}` -> inflightEntry
  const activeAbortControllers = new Set();
  const prefetchQueue = []; // [{ token, url, segIdx }]
  let activePrefetches = 0;
  let segmentCacheBytes = 0;
  const MAX_SEGMENT_ITEMS = 40;
  const MAX_SEGMENT_BYTES = 48 * 1024 * 1024; // 48 MB total RAM budget
  const MAX_SINGLE_SEGMENT_BYTES = 12 * 1024 * 1024; // 12 MB max single segment
  const SEGMENT_TTL_MS = 10 * 60 * 1000; // 10 minutes
  const PLAYLIST_VOD_TTL_MS = 5 * 60 * 1000; // 5 minutes
  const MAX_CONCURRENT_PREFETCH = 2;
  const LOOKAHEAD_SEGMENTS = 3;

  function setCachedSegment(key, entry) {
    if (!entry?.buf || entry.buf.length === 0 || entry.buf.length > MAX_SINGLE_SEGMENT_BYTES) return;
    if (segmentCache.has(key)) {
      segmentCacheBytes -= segmentCache.get(key).buf.length;
      segmentCache.delete(key);
    }
    segmentCache.set(key, entry);
    segmentCacheBytes += entry.buf.length;
    while (segmentCache.size > MAX_SEGMENT_ITEMS || segmentCacheBytes > MAX_SEGMENT_BYTES) {
      const oldestKey = segmentCache.keys().next().value;
      if (!oldestKey || oldestKey === key) break;
      const old = segmentCache.get(oldestKey);
      if (old?.buf) segmentCacheBytes -= old.buf.length;
      segmentCache.delete(oldestKey);
    }
  }

  function getCachedSegment(key) {
    const hit = segmentCache.get(key);
    if (!hit) return null;
    if (Date.now() - hit.cachedAt > SEGMENT_TTL_MS) {
      segmentCacheBytes -= hit.buf.length;
      segmentCache.delete(key);
      return null;
    }
    // Touch LRU order
    segmentCache.delete(key);
    segmentCache.set(key, hit);
    return hit;
  }

  function clearStreamCache() {
    prefetchQueue.length = 0;
    for (const ctrl of activeAbortControllers) {
      try {
        ctrl.abort();
      } catch {
        // ignore abort errors
      }
    }
    activeAbortControllers.clear();
    segmentInflight.clear();
    segmentCache.clear();
    segmentCacheBytes = 0;
    for (const s of sessions.values()) {
      s.mediaPlaylists?.clear();
      s.prewarmStarted = false;
    }
  }

  // 2-tier cover image cache (L1 Memory LRU + L2 Bounded Persistent Disk with LRU + TTL pruning)
  const imageCache = new Map(); // key -> { buf, contentType, etag, cachedAt }
  const imageInflight = new Map(); // key -> Promise<{ status, buf, contentType, etag }>
  let imageCacheBytes = 0;
  const MAX_IMAGE_ITEMS = 120;
  const MAX_IMAGE_BYTES = 24 * 1024 * 1024;
  const MAX_SINGLE_IMAGE_BYTES = 4 * 1024 * 1024;
  const IMAGE_DISK_TTL_MS = Number(config?.imageDiskTtlMs || 7 * 24 * 60 * 60 * 1000); // 7 days
  const IMAGE_DISK_MAX_BYTES = Number(config?.imageDiskMaxBytes || 120 * 1024 * 1024); // 120 MB
  const IMAGE_DISK_MAX_ITEMS = Number(config?.imageDiskMaxItems || 600); // 600 covers
  const imageCacheDir = config?.dataDir ? path.join(config.dataDir, 'image-cache') : '';
  let diskWritesSincePrune = 0;
  let diskPruneInflight = null;
  let diskCacheSummary = { diskItems: 0, diskBytes: 0, prunedCount: 0, lastPrunedAt: 0 };

  function setMemImage(key, entry) {
    if (!entry?.buf || entry.buf.length > MAX_SINGLE_IMAGE_BYTES) return;
    if (imageCache.has(key)) {
      imageCacheBytes -= imageCache.get(key).buf.length;
      imageCache.delete(key);
    }
    imageCache.set(key, entry);
    imageCacheBytes += entry.buf.length;
    while (imageCache.size > MAX_IMAGE_ITEMS || imageCacheBytes > MAX_IMAGE_BYTES) {
      const oldestKey = imageCache.keys().next().value;
      if (!oldestKey || oldestKey === key) break;
      const old = imageCache.get(oldestKey);
      if (old?.buf) imageCacheBytes -= old.buf.length;
      imageCache.delete(oldestKey);
    }
  }

  function getMemImage(key) {
    const hit = imageCache.get(key);
    if (!hit) return null;
    // Touch LRU order
    imageCache.delete(key);
    imageCache.set(key, hit);
    return hit;
  }

  async function readDiskImage(key) {
    if (!imageCacheDir) return null;
    const binPath = path.join(imageCacheDir, `${key}.bin`);
    const metaPath = path.join(imageCacheDir, `${key}.json`);
    try {
      const [metaRaw, buf] = await Promise.all([
        fs.promises.readFile(metaPath, 'utf8'),
        fs.promises.readFile(binPath),
      ]);
      const meta = JSON.parse(metaRaw);
      if (!meta || Date.now() - Number(meta.cachedAt || 0) > IMAGE_DISK_TTL_MS) {
        fs.promises.unlink(binPath).catch(() => {});
        fs.promises.unlink(metaPath).catch(() => {});
        return null;
      }
      // Touch mtime asynchronously so hot covers stay fresh under LRU disk eviction
      const nowDate = new Date();
      fs.promises.utimes(binPath, nowDate, nowDate).catch(() => {});
      const entry = {
        buf,
        contentType: meta.contentType || 'image/jpeg',
        etag: meta.etag || `"${key.slice(0, 16)}"`,
        cachedAt: meta.cachedAt || Date.now(),
      };
      setMemImage(key, entry);
      return entry;
    } catch {
      return null;
    }
  }

  async function pruneDiskImageCache() {
    if (!imageCacheDir) {
      diskCacheSummary = { diskItems: 0, diskBytes: 0, prunedCount: 0, lastPrunedAt: Date.now() };
      return diskCacheSummary;
    }
    if (diskPruneInflight) return diskPruneInflight;

    diskPruneInflight = (async () => {
      let names;
      try {
        names = await fs.promises.readdir(imageCacheDir);
      } catch {
        diskCacheSummary = { diskItems: 0, diskBytes: 0, prunedCount: 0, lastPrunedAt: Date.now() };
        return diskCacheSummary;
      }

      const pairs = new Map(); // stem -> { hasBin, hasJson }
      for (const name of names) {
        if (name.endsWith('.bin')) {
          const stem = name.slice(0, -4);
          const cur = pairs.get(stem) || { hasBin: false, hasJson: false };
          cur.hasBin = true;
          pairs.set(stem, cur);
        } else if (name.endsWith('.json')) {
          const stem = name.slice(0, -5);
          const cur = pairs.get(stem) || { hasBin: false, hasJson: false };
          cur.hasJson = true;
          pairs.set(stem, cur);
        }
      }

      const now = Date.now();
      const validEntries = [];
      let prunedCount = 0;

      for (const [stem, flags] of pairs.entries()) {
        const binPath = path.join(imageCacheDir, `${stem}.bin`);
        const metaPath = path.join(imageCacheDir, `${stem}.json`);
        if (!flags.hasBin || !flags.hasJson) {
          if (flags.hasBin) await fs.promises.unlink(binPath).catch(() => {});
          if (flags.hasJson) await fs.promises.unlink(metaPath).catch(() => {});
          prunedCount += 1;
          continue;
        }
        try {
          const [binStat, metaStat] = await Promise.all([
            fs.promises.stat(binPath),
            fs.promises.stat(metaPath),
          ]);
          const ageMs = now - Math.max(binStat.mtimeMs, metaStat.mtimeMs);
          if (ageMs > IMAGE_DISK_TTL_MS) {
            await Promise.all([
              fs.promises.unlink(binPath).catch(() => {}),
              fs.promises.unlink(metaPath).catch(() => {}),
            ]);
            prunedCount += 1;
            continue;
          }
          validEntries.push({
            stem,
            binPath,
            metaPath,
            size: (binStat.size || 0) + (metaStat.size || 0),
            mtimeMs: binStat.mtimeMs,
          });
        } catch {
          // entry removed concurrently
        }
      }

      // Evict oldest LRU entries until within both item count and byte limits
      validEntries.sort((a, b) => a.mtimeMs - b.mtimeMs);
      let totalBytes = validEntries.reduce((sum, e) => sum + e.size, 0);
      let idx = 0;
      while (
        idx < validEntries.length &&
        (validEntries.length - idx > IMAGE_DISK_MAX_ITEMS || totalBytes > IMAGE_DISK_MAX_BYTES)
      ) {
        const victim = validEntries[idx++];
        totalBytes -= victim.size;
        prunedCount += 1;
        await Promise.all([
          fs.promises.unlink(victim.binPath).catch(() => {}),
          fs.promises.unlink(victim.metaPath).catch(() => {}),
        ]);
      }

      diskCacheSummary = {
        diskItems: validEntries.length - idx,
        diskBytes: Math.max(0, totalBytes),
        prunedCount,
        lastPrunedAt: Date.now(),
      };
      return diskCacheSummary;
    })().finally(() => {
      diskPruneInflight = null;
    });

    return diskPruneInflight;
  }

  async function getImageCacheStats() {
    let diskItems = 0;
    let diskBytes = 0;
    if (imageCacheDir) {
      try {
        const names = await fs.promises.readdir(imageCacheDir);
        for (const name of names) {
          if (!name.endsWith('.bin') && !name.endsWith('.json')) continue;
          try {
            const st = await fs.promises.stat(path.join(imageCacheDir, name));
            diskBytes += st.size || 0;
            if (name.endsWith('.bin')) diskItems += 1;
          } catch {
            // ignore vanished file
          }
        }
      } catch {
        // cache dir does not exist yet
      }
    }
    return {
      dir: imageCacheDir,
      memoryItems: imageCache.size,
      memoryBytes: imageCacheBytes,
      diskItems,
      diskBytes,
      maxDiskItems: IMAGE_DISK_MAX_ITEMS,
      maxDiskBytes: IMAGE_DISK_MAX_BYTES,
      ttlDays: Math.round(IMAGE_DISK_TTL_MS / (24 * 60 * 60 * 1000)),
    };
  }

  function writeDiskImageAsync(key, entry) {
    if (!imageCacheDir || !entry?.buf || entry.buf.length > MAX_SINGLE_IMAGE_BYTES) return;
    const binPath = path.join(imageCacheDir, `${key}.bin`);
    const metaPath = path.join(imageCacheDir, `${key}.json`);
    fs.promises
      .mkdir(imageCacheDir, { recursive: true })
      .then(() =>
        Promise.all([
          fs.promises.writeFile(binPath, entry.buf),
          fs.promises.writeFile(
            metaPath,
            JSON.stringify({
              contentType: entry.contentType,
              etag: entry.etag,
              cachedAt: entry.cachedAt,
            }),
            'utf8'
          ),
        ])
      )
      .then(() => {
        diskWritesSincePrune += 1;
        if (diskWritesSincePrune >= 25) {
          diskWritesSincePrune = 0;
          pruneDiskImageCache().catch(() => {});
        }
      })
      .catch(() => {});
  }

  const startupPruneTimer = imageCacheDir
    ? setTimeout(() => pruneDiskImageCache().catch(() => {}), 3000)
    : null;
  startupPruneTimer?.unref?.();

  const periodicPruneTimer = imageCacheDir
    ? setInterval(() => pruneDiskImageCache().catch(() => {}), 30 * 60 * 1000)
    : null;
  periodicPruneTimer?.unref?.();

  function clearImageCache() {
    imageCache.clear();
    imageCacheBytes = 0;
    diskWritesSincePrune = 0;
    diskCacheSummary = { diskItems: 0, diskBytes: 0, prunedCount: 0, lastPrunedAt: Date.now() };
    if (imageCacheDir && fs.existsSync(imageCacheDir)) {
      try {
        fs.rmSync(imageCacheDir, { recursive: true, force: true });
      } catch {
        // ignore disk cleanup errors
      }
    }
  }

  function close() {
    if (startupPruneTimer) clearTimeout(startupPruneTimer);
    if (periodicPruneTimer) clearInterval(periodicPruneTimer);
    clearStreamCache();
    httpAgent.destroy();
    httpsAgent.destroy();
    mediaHttpAgent.destroy();
    mediaHttpsAgent.destroy();
  }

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
    assertSafeUrlSync(url, getSsrfOpts());
    pruneSessions();
    const cleanHeaders = sanitizeHeaderMap(headers);
    const keySeed = JSON.stringify({ url, cleanHeaders });
    const token = crypto.createHash('sha256').update(keySeed).digest('base64url').slice(0, 20);
    const isHls = type === 'hls' || /\.m3u8(?:$|\?)/i.test(url);
    const existing = sessions.get(token);
    if (existing && Date.now() - existing.createdAt <= SESSION_TTL_MS) {
      existing.createdAt = Date.now();
      existing.title = title || existing.title;
      existing.isHls = existing.isHls || isHls;
    } else {
      sessions.set(token, {
        token,
        url,
        headers: cleanHeaders,
        type,
        title,
        isHls,
        createdAt: Date.now(),
        mediaPlaylists: new Map(), // finalUrl -> { buf, cachedAt }
        segmentUrls: [],
        segmentIndexMap: new Map(),
        auxUrls: new Set(),
        lastRequestedSegIdx: -1,
        prewarmStarted: false,
      });
    }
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

  function inspectMediaPlaylist(rawText, baseUpstreamUrl) {
    const resolveAbs = (rawUri) => {
      const trimmed = String(rawUri || '').trim();
      if (!trimmed) return '';
      try {
        return new URL(trimmed, baseUpstreamUrl).toString();
      } catch {
        return '';
      }
    };

    const lines = rawText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const isMaster = /#EXT-X-(?:I-FRAME-)?STREAM-INF:/i.test(rawText);

    if (isMaster) {
      const variants = [];
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (line.startsWith('#EXT-X-STREAM-INF:')) {
          const bwMatch = /BANDWIDTH=(\d+)/i.exec(line);
          const next = lines[i + 1];
          if (next && !next.startsWith('#')) {
            const abs = resolveAbs(next);
            if (abs) {
              variants.push({ url: abs, bandwidth: bwMatch ? Number(bwMatch[1]) : 0 });
            }
            i++;
          }
        }
      }
      variants.sort((a, b) => b.bandwidth - a.bandwidth);
      return {
        isMaster: true,
        isVod: false,
        bestVariantUrl: variants[0]?.url || '',
        auxUrls: [],
        segments: [],
      };
    }

    const isVod =
      /#EXT-X-ENDLIST/i.test(rawText) || /#EXT-X-PLAYLIST-TYPE\s*:\s*VOD/i.test(rawText);
    const auxUrls = [];
    const auxSeen = new Set();
    const segments = [];

    for (const line of lines) {
      if (line.startsWith('#')) {
        if (/^#EXT-X-(?:MAP|KEY):/i.test(line)) {
          const m = /URI="([^"]+)"/i.exec(line);
          if (m && m[1]) {
            const abs = resolveAbs(m[1]);
            if (abs && !auxSeen.has(abs)) {
              auxSeen.add(abs);
              auxUrls.push(abs);
            }
          }
        }
        continue;
      }
      const abs = resolveAbs(line);
      if (abs) segments.push(abs);
    }

    return {
      isMaster: false,
      isVod,
      bestVariantUrl: '',
      auxUrls,
      segments,
    };
  }

  function isRetryableNetworkError(err) {
    if (!err) return false;
    if (err.name === 'AbortError' || err.code === 'ABORT_ERR') return false;
    const code = String(err.code || '');
    if (['ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ECONNREFUSED', 'EAI_AGAIN', 'ENOTFOUND'].includes(code)) {
      return true;
    }
    return /socket hang up|timeout|ECONNRESET|ETIMEDOUT/i.test(String(err.message || ''));
  }

  function sleepAbortable(ms, signal) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new DOMException('Aborted', 'AbortError'));
        return;
      }
      const timer = setTimeout(() => {
        if (signal) signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      const onAbort = () => {
        clearTimeout(timer);
        reject(new DOMException('Aborted', 'AbortError'));
      };
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  async function requestUpstreamOnce(
    targetUrl,
    method,
    headers,
    { isMedia = false, signal = null, timeoutMs = 15000 } = {},
    redirectCount = 0
  ) {
    if (signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }
    if (redirectCount > 6) {
      throw new Error('Too many redirects from upstream');
    }

    const parsed = await assertSafeUpstreamUrl(targetUrl, getSsrfOpts());

    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new DOMException('Aborted', 'AbortError'));
        return;
      }

      const isHttps = parsed.protocol === 'https:';
      const client = isHttps ? https : http;
      const agent = isMedia
        ? isHttps
          ? mediaHttpsAgent
          : mediaHttpAgent
        : isHttps
          ? httpsAgent
          : httpAgent;

      let settled = false;
      let req = null;

      const cleanupAbort = () => {
        if (signal) signal.removeEventListener('abort', onAbort);
      };

      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanupAbort();
        if (req) req.destroy(new DOMException('Aborted', 'AbortError'));
        reject(new DOMException('Aborted', 'AbortError'));
      };

      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }

      req = client.request(
        parsed,
        {
          method: method === 'HEAD' ? 'HEAD' : 'GET',
          headers,
          agent,
          timeout: timeoutMs,
        },
        (upRes) => {
          if (settled) {
            upRes.destroy();
            return;
          }
          const status = upRes.statusCode || 502;
          if ([301, 302, 303, 307, 308].includes(status) && upRes.headers.location) {
            upRes.resume();
            cleanupAbort();
            settled = true;
            const nextUrl = new URL(upRes.headers.location, targetUrl).toString();
            requestUpstreamOnce(nextUrl, method, headers, { isMedia, signal, timeoutMs }, redirectCount + 1).then(
              resolve,
              reject
            );
            return;
          }
          settled = true;
          cleanupAbort();
          resolve({ upRes, finalUrl: targetUrl });
        }
      );

      req.on('socket', (sock) => {
        if (typeof sock.setNoDelay === 'function') sock.setNoDelay(true);
      });
      req.on('timeout', () => {
        req.destroy(new Error('Upstream request timeout'));
      });
      req.on('error', (err) => {
        if (settled) return;
        settled = true;
        cleanupAbort();
        reject(err);
      });
      req.end();
    });
  }

  async function requestUpstreamWithRetry(
    targetUrl,
    method,
    headers,
    { isMedia = true, signal = null, maxRetries = 2, timeoutMs = 15000 } = {}
  ) {
    const canRetry = method === 'GET' || method === 'HEAD';
    const attempts = canRetry ? Math.max(0, maxRetries) + 1 : 1;

    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        const result = await requestUpstreamOnce(targetUrl, method, headers, { isMedia, signal, timeoutMs });
        const status = result.upRes.statusCode || 502;
        if (attempt < attempts && [502, 503, 504, 429].includes(status)) {
          result.upRes.resume();
          const backoffMs = status === 429 ? 320 * attempt : 160 * attempt;
          await sleepAbortable(backoffMs, signal);
          continue;
        }
        return result;
      } catch (err) {
        if (attempt < attempts && isRetryableNetworkError(err) && !signal?.aborted) {
          await sleepAbortable(160 * attempt, signal);
          continue;
        }
        throw err;
      }
    }
    throw new Error('Upstream request failed after retries');
  }

  function requestUpstream(targetUrl, method, headers) {
    return requestUpstreamOnce(targetUrl, method, headers, { isMedia: false });
  }

  function buildUpstreamHeaders(sessionHeaders, reqHeaders) {
    const out = {
      'User-Agent': DEFAULT_USER_AGENT,
      Accept: '*/*',
      'Accept-Encoding': 'identity',
      ...sessionHeaders,
    };

    // Pass through Range header for accurate seeking
    if (reqHeaders && reqHeaders.range) {
      out.Range = reqHeaders.range;
    }

    // Ensure Referer/Origin case consistency and strip browser host headers
    delete out.Host;
    delete out.host;
    return out;
  }

  function serveBufferWithRange(req, res, buf, contentType, cacheStatus = 'HIT') {
    const totalLen = buf.length;
    const baseHeaders = {
      'Content-Type': contentType || 'application/octet-stream',
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'private, max-age=600',
      'X-Animer-Proxy-Cache': cacheStatus,
    };

    const rangeHeader = req.headers.range;
    if (rangeHeader) {
      const m = /^bytes=(\d*)-(\d*)$/i.exec(String(rangeHeader).trim());
      if (!m) {
        res.writeHead(416, { ...baseHeaders, 'Content-Range': `bytes */${totalLen}` });
        res.end();
        return;
      }
      let start;
      let end;
      if (m[1] === '' && m[2] !== '') {
        const suffix = Number(m[2]);
        start = Math.max(0, totalLen - suffix);
        end = totalLen - 1;
      } else {
        start = m[1] ? Number(m[1]) : 0;
        end = m[2] ? Math.min(Number(m[2]), totalLen - 1) : totalLen - 1;
      }
      if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= totalLen) {
        res.writeHead(416, { ...baseHeaders, 'Content-Range': `bytes */${totalLen}` });
        res.end();
        return;
      }
      const slice = buf.subarray(start, end + 1);
      res.writeHead(206, {
        ...baseHeaders,
        'Content-Range': `bytes ${start}-${end}/${totalLen}`,
        'Content-Length': slice.length,
      });
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      res.end(slice);
      return;
    }

    res.writeHead(200, {
      ...baseHeaders,
      'Content-Length': totalLen,
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    res.end(buf);
  }

  function startSegmentFetch(session, segUrl, { isBackground = false } = {}) {
    const key = `${session.token}|${segUrl}`;
    const existing = segmentInflight.get(key);
    if (existing) {
      return { entry: existing, joined: true };
    }

    const controller = new AbortController();
    activeAbortControllers.add(controller);

    let resolveHeaders;
    let rejectHeaders;
    const headersPromise = new Promise((resFn, rejFn) => {
      resolveHeaders = resFn;
      rejectHeaders = rejFn;
    });
    // Prevent unhandled rejection when background prefetch fails/aborts with no foreground waiter
    headersPromise.catch(() => {});

    let resolveComplete;
    const completePromise = new Promise((resFn) => {
      resolveComplete = resFn;
    });

    const entry = {
      key,
      segUrl,
      chunks: [],
      totalBytes: 0,
      overflow: false,
      status: 0,
      contentType: guessMediaMime(segUrl),
      contentLength: '',
      cachedBuf: null,
      consumers: new Set(),
      done: false,
      error: null,
      controller,
      headersPromise,
      completePromise,
    };

    segmentInflight.set(key, entry);

    (async () => {
      let headersSettled = false;
      try {
        const upstreamHeaders = buildUpstreamHeaders(session.headers, {});
        const { upRes, finalUrl } = await requestUpstreamWithRetry(segUrl, 'GET', upstreamHeaders, {
          isMedia: true,
          signal: controller.signal,
          maxRetries: isBackground ? 1 : 2,
          timeoutMs: 15000,
        });

        entry.status = upRes.statusCode || 502;
        entry.contentType = String(upRes.headers['content-type'] || '') || guessMediaMime(finalUrl);
        entry.contentLength = upRes.headers['content-length'] ? String(upRes.headers['content-length']) : '';
        const declaredLen = Number(entry.contentLength || 0);
        if (declaredLen > MAX_SINGLE_SEGMENT_BYTES) {
          entry.overflow = true;
        }

        headersSettled = true;
        resolveHeaders(entry);

        const onAbortStream = () => {
          upRes.destroy();
        };
        controller.signal.addEventListener('abort', onAbortStream, { once: true });

        await new Promise((resolveBody, rejectBody) => {
          upRes.on('data', (chunk) => {
            if (entry.status === 200 && !entry.overflow) {
              if (entry.totalBytes + chunk.length <= MAX_SINGLE_SEGMENT_BYTES) {
                entry.chunks.push(chunk);
                entry.totalBytes += chunk.length;
              } else {
                entry.overflow = true;
                entry.chunks = [];
                if (isBackground && entry.consumers.size === 0) {
                  upRes.destroy();
                  return;
                }
              }
            }
            for (const consumer of entry.consumers) {
              consumer.write(chunk);
            }
          });
          upRes.on('end', resolveBody);
          upRes.on('error', rejectBody);
        }).finally(() => {
          controller.signal.removeEventListener('abort', onAbortStream);
        });

        entry.done = true;
        if (entry.status === 200 && !entry.overflow && entry.totalBytes > 0) {
          const buf = Buffer.concat(entry.chunks, entry.totalBytes);
          entry.cachedBuf = buf;
          entry.chunks = [];
          setCachedSegment(key, {
            buf,
            contentType: entry.contentType,
            cachedAt: Date.now(),
          });
        }
        for (const consumer of entry.consumers) {
          consumer.end();
        }
        entry.consumers.clear();
      } catch (err) {
        entry.error = err;
        entry.done = true;
        if (!headersSettled) {
          headersSettled = true;
          rejectHeaders(err);
        }
        for (const consumer of entry.consumers) {
          consumer.error(err);
        }
        entry.consumers.clear();
      } finally {
        segmentInflight.delete(key);
        activeAbortControllers.delete(controller);
        resolveComplete(entry);
      }
    })();

    return { entry, joined: false };
  }

  function prunePrefetchQueueForSeek(token, currentSegIdx) {
    for (let i = prefetchQueue.length - 1; i >= 0; i--) {
      const job = prefetchQueue[i];
      if (job.token !== token) continue;
      if (typeof job.segIdx === 'number' && (job.segIdx < currentSegIdx - 1 || job.segIdx > currentSegIdx + 5)) {
        prefetchQueue.splice(i, 1);
      }
    }
  }

  function enqueuePrefetch(session, segUrl, segIdx = null) {
    if (!session || !segUrl || !isHttpUrl(segUrl)) return;
    const key = `${session.token}|${segUrl}`;
    if (getCachedSegment(key) || segmentInflight.has(key)) return;
    if (prefetchQueue.some((j) => j.key === key)) return;
    if (prefetchQueue.length >= 24) {
      prefetchQueue.shift();
    }
    prefetchQueue.push({ key, token: session.token, url: segUrl, segIdx });
    drainPrefetchQueue();
  }

  function drainPrefetchQueue() {
    while (activePrefetches < MAX_CONCURRENT_PREFETCH && prefetchQueue.length > 0) {
      const job = prefetchQueue.shift();
      if (!job) break;
      const session = getSession(job.token);
      if (!session) continue;
      if (getCachedSegment(job.key) || segmentInflight.has(job.key)) continue;

      activePrefetches += 1;
      const { entry } = startSegmentFetch(session, job.url, { isBackground: true });
      entry.completePromise
        .catch(() => {})
        .finally(() => {
          activePrefetches = Math.max(0, activePrefetches - 1);
          drainPrefetchQueue();
        });
    }
  }

  function recordMediaPlaylistAndPrefetch(session, rawText, finalUrl, token, { prefetchCount = LOOKAHEAD_SEGMENTS } = {}) {
    const proxyBasePath = `/api/proxy/stream/${token}/asset`;
    const rewritten = rewriteM3u8(rawText, finalUrl, proxyBasePath);
    const buf = Buffer.from(rewritten, 'utf8');
    const info = inspectMediaPlaylist(rawText, finalUrl);

    if (!info.isMaster) {
      if (info.isVod) {
        session.mediaPlaylists.set(finalUrl, { buf, cachedAt: Date.now() });
      }
      session.segmentUrls = info.segments;
      session.segmentIndexMap = new Map(info.segments.map((u, idx) => [u, idx]));
      for (const aux of info.auxUrls) {
        session.auxUrls.add(aux);
        enqueuePrefetch(session, aux, -1);
      }
      const initialCount = Math.min(prefetchCount, info.segments.length);
      for (let i = 0; i < initialCount; i++) {
        enqueuePrefetch(session, info.segments[i], i);
      }
    }

    return { buf, info };
  }

  function prewarmSession(token) {
    const session = getSession(token);
    if (!session) return { ok: false, warming: false };
    if (!session.isHls || session.prewarmStarted) {
      return { ok: true, warming: false };
    }
    session.prewarmStarted = true;

    const controller = new AbortController();
    activeAbortControllers.add(controller);

    (async () => {
      try {
        const upstreamHeaders = buildUpstreamHeaders(session.headers, {});
        const fetchPlaylistText = async (plUrl) => {
          const { upRes, finalUrl } = await requestUpstreamWithRetry(plUrl, 'GET', upstreamHeaders, {
            isMedia: true,
            signal: controller.signal,
            maxRetries: 1,
            timeoutMs: 12000,
          });
          if ((upRes.statusCode || 502) < 200 || (upRes.statusCode || 502) >= 300) {
            upRes.resume();
            return null;
          }
          const chunks = [];
          let total = 0;
          for await (const chunk of upRes) {
            total += chunk.length;
            if (total > 8 * 1024 * 1024) {
              upRes.destroy();
              return null;
            }
            chunks.push(chunk);
          }
          return { text: Buffer.concat(chunks).toString('utf8'), finalUrl };
        };

        const top = await fetchPlaylistText(session.url);
        if (!top || !top.text.trimStart().startsWith('#EXTM3U')) return;

        const topParsed = recordMediaPlaylistAndPrefetch(session, top.text, top.finalUrl, token, {
          prefetchCount: 2,
        });
        if (topParsed.info.isMaster && topParsed.info.bestVariantUrl) {
          const sub = await fetchPlaylistText(topParsed.info.bestVariantUrl);
          if (sub && sub.text.trimStart().startsWith('#EXTM3U')) {
            recordMediaPlaylistAndPrefetch(session, sub.text, sub.finalUrl, token, {
              prefetchCount: 2,
            });
          }
        }
      } catch {
        // Prewarm is strictly best-effort
      } finally {
        activeAbortControllers.delete(controller);
      }
    })();

    return { ok: true, warming: true };
  }

  async function serveHlsSegment(req, res, session, segUrl) {
    const segIdx = session.segmentIndexMap.get(segUrl);
    if (typeof segIdx === 'number') {
      session.lastRequestedSegIdx = segIdx;
      prunePrefetchQueueForSeek(session.token, segIdx);
      for (let offset = 1; offset <= LOOKAHEAD_SEGMENTS; offset++) {
        const nextUrl = session.segmentUrls[segIdx + offset];
        if (nextUrl) enqueuePrefetch(session, nextUrl, segIdx + offset);
      }
    }

    const cacheKey = `${session.token}|${segUrl}`;
    const cached = getCachedSegment(cacheKey);
    if (cached) {
      serveBufferWithRange(req, res, cached.buf, cached.contentType, 'HIT');
      return true;
    }

    const hasRange = Boolean(req.headers.range);

    // If Range requested on an already in-flight segment, wait for completion and serve exact 206 from RAM
    if (hasRange) {
      const inflight = segmentInflight.get(cacheKey);
      if (inflight && !inflight.overflow) {
        const finished = await inflight.completePromise;
        if (finished?.cachedBuf) {
          serveBufferWithRange(req, res, finished.cachedBuf, finished.contentType, 'COALESCE');
          return true;
        }
      }
      return false; // fall back to direct upstream Range streaming
    }

    if (req.method === 'HEAD') {
      return false;
    }

    const { entry, joined } = startSegmentFetch(session, segUrl, { isBackground: false });
    try {
      await entry.headersPromise;
    } catch {
      return false;
    }

    if (entry.overflow && !entry.done) {
      // Segment exceeds 12MB RAM cache cap and already dropped early chunks; stream directly
      return false;
    }

    if (entry.done) {
      if (entry.cachedBuf) {
        serveBufferWithRange(req, res, entry.cachedBuf, entry.contentType, joined ? 'COALESCE' : 'MISS');
        return true;
      }
      if (entry.error) {
        throw entry.error;
      }
      return false;
    }

    const respHeaders = {
      'Content-Type': entry.contentType || guessMediaMime(segUrl),
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'private, max-age=600',
      'X-Animer-Proxy-Cache': joined ? 'COALESCE' : 'MISS',
    };
    if (entry.contentLength) {
      respHeaders['Content-Length'] = entry.contentLength;
    }

    res.writeHead(entry.status || 200, respHeaders);
    for (const chunk of entry.chunks) {
      if (res.destroyed || res.writableEnded) return true;
      res.write(chunk);
    }

    await new Promise((resolveDone) => {
      const consumer = {
        write: (chunk) => {
          if (!res.destroyed && !res.writableEnded) {
            res.write(chunk);
          }
        },
        end: () => {
          if (!res.destroyed && !res.writableEnded) {
            res.end();
          }
          resolveDone();
        },
        error: () => {
          if (!res.destroyed && !res.writableEnded) {
            res.destroy();
          }
          resolveDone();
        },
      };

      entry.consumers.add(consumer);
      res.on('close', () => {
        entry.consumers.delete(consumer);
        resolveDone();
      });
    });

    return true;
  }

  async function handleStreamProxy(req, res, urlObj) {
    setCorsHeaders(res, { allowAny: true });
    if (req.socket && typeof req.socket.setNoDelay === 'function') {
      req.socket.setNoDelay(true);
    }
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
    try {
      await assertSafeUpstreamUrl(targetUrl, getSsrfOpts());
    } catch (err) {
      res.writeHead(Number(err?.statusCode) || 403, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: err.message }));
      return;
    }

    try {
      // 1. Cached VOD rewritten media playlist fast-path
      if (req.method === 'GET' && session.mediaPlaylists?.has(targetUrl)) {
        const plHit = session.mediaPlaylists.get(targetUrl);
        if (plHit && Date.now() - plHit.cachedAt <= PLAYLIST_VOD_TTL_MS) {
          res.writeHead(200, {
            'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
            'Content-Length': plHit.buf.length,
            'Cache-Control': 'no-cache',
            'X-Animer-Proxy-Cache': 'HIT',
          });
          res.end(plHit.buf);
          return;
        }
        session.mediaPlaylists.delete(targetUrl);
      }

      // 2. Known HLS segment or init/key resource -> serve via RAM LRU cache / progressive coalesce + lookahead
      const isKnownSegment =
        Boolean(overrideUrl) && (session.segmentIndexMap.has(overrideUrl) || session.auxUrls.has(overrideUrl));
      if (isKnownSegment) {
        const handled = await serveHlsSegment(req, res, session, overrideUrl);
        if (handled) return;
      }

      // 3. Standard upstream proxy with Keep-Alive media pool, automatic retry, and clean disconnect handling
      const upstreamHeaders = buildUpstreamHeaders(session.headers, req.headers);
      const reqController = new AbortController();
      const onEarlyClose = () => {
        if (!res.writableEnded) reqController.abort();
      };
      res.on('close', onEarlyClose);

      let upRes;
      let finalUrl;
      try {
        ({ upRes, finalUrl } = await requestUpstreamWithRetry(targetUrl, req.method, upstreamHeaders, {
          isMedia: true,
          signal: reqController.signal,
          maxRetries: 2,
          timeoutMs: 15000,
        }));
      } finally {
        res.off('close', onEarlyClose);
      }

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
          const { buf } = recordMediaPlaylistAndPrefetch(session, rawText, finalUrl, token);
          res.writeHead(200, {
            'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
            'Content-Length': buf.length,
            'Cache-Control': 'no-cache',
            'X-Animer-Proxy-Cache': 'MISS',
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
        'X-Animer-Proxy-Cache': 'BYPASS',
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

      res.on('close', () => {
        if (!res.writableEnded) upRes.destroy();
      });
      upRes.on('error', () => {
        if (!res.destroyed) res.destroy();
      });
      upRes.pipe(res);
    } catch (err) {
      if (err?.name === 'AbortError' || res.destroyed) return;
      if (!res.headersSent) {
        const status = Number(err?.statusCode) || 502;
        res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: status === 403 ? err.message : 'Upstream stream proxy failed', details: err.message }));
      } else {
        res.end();
      }
    }
  }

  function sendCachedImage(req, res, entry) {
    const baseHeaders = {
      'Content-Type': entry.contentType || 'image/jpeg',
      'Cache-Control': 'public, max-age=604800, immutable',
      ETag: entry.etag,
    };
    if (req.headers['if-none-match'] && req.headers['if-none-match'] === entry.etag) {
      res.writeHead(304, baseHeaders);
      res.end();
      return;
    }
    res.writeHead(200, {
      ...baseHeaders,
      'Content-Length': entry.buf.length,
    });
    res.end(entry.buf);
  }

  function resolveUpgradedImageUrl(rawUrl) {
    const httpsUrl = String(rawUrl || '').replace(/^http:\/\/(lain\.bgm\.tv\/)/i, 'https://$1');
    // Upgrade blurry legacy Bangumi thumbnails (/pic/cover/c|m|s|g/ or /r/100|200|400/) to crisp 800px HD
    const legacyThumb = /^(https:\/\/lain\.bgm\.tv)(?:\/r\/(?:100|200|400))?\/pic\/cover\/[cmsg]\/(.+)$/i.exec(httpsUrl);
    if (legacyThumb) {
      return `${legacyThumb[1]}/r/800/pic/cover/l/${legacyThumb[2]}`;
    }
    const lowResResize = /^(https:\/\/lain\.bgm\.tv)\/r\/(?:100|200|400)\/pic\/cover\/l\/(.+)$/i.exec(httpsUrl);
    if (lowResResize) {
      return `${lowResResize[1]}/r/800/pic/cover/l/${lowResResize[2]}`;
    }
    return rawUrl;
  }

  async function fetchImagePayload(imgUrl, referer) {
    const { upRes } = await requestUpstream(imgUrl, 'GET', {
      'User-Agent': DEFAULT_USER_AGENT,
      Referer: referer,
      Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
    });
    const status = upRes.statusCode || 502;
    const contentType = String(upRes.headers['content-type'] || 'image/jpeg');
    const chunks = [];
    let total = 0;
    let overflow = false;
    for await (const chunk of upRes) {
      total += chunk.length;
      if (total > MAX_SINGLE_IMAGE_BYTES) {
        overflow = true;
        upRes.destroy();
        break;
      }
      chunks.push(chunk);
    }
    if (overflow) {
      throw new Error('Image exceeds 4MB proxy cache limit');
    }
    return { status, buf: Buffer.concat(chunks), contentType };
  }

  async function handleImageProxy(req, res, urlObj) {
    setCorsHeaders(res, { origin: res._animerCorsOrigin || '', allowAny: false });
    const targetUrl = urlObj.searchParams.get('url');
    if (!targetUrl || !isHttpUrl(targetUrl)) {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Invalid image URL');
      return;
    }

    const effectiveUrl = resolveUpgradedImageUrl(targetUrl);
    try {
      await assertSafeUpstreamUrl(effectiveUrl, getSsrfOpts());
      if (effectiveUrl !== targetUrl) {
        await assertSafeUpstreamUrl(targetUrl, getSsrfOpts());
      }
    } catch (err) {
      res.writeHead(Number(err?.statusCode) || 403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(err.message);
      return;
    }
    const referer = urlObj.searchParams.get('referer') || new URL(effectiveUrl).origin + '/';
    const cacheKey = crypto.createHash('sha256').update(`${effectiveUrl}|${referer}`).digest('hex');

    // L1 memory hit
    const memHit = getMemImage(cacheKey);
    if (memHit) {
      sendCachedImage(req, res, memHit);
      return;
    }

    // L2 disk hit
    const diskHit = await readDiskImage(cacheKey);
    if (diskHit) {
      sendCachedImage(req, res, diskHit);
      return;
    }

    // Deduplicate concurrent fetches for the same image URL
    let inflightPromise = imageInflight.get(cacheKey);
    if (!inflightPromise) {
      inflightPromise = (async () => {
        let fetched;
        try {
          fetched = await fetchImagePayload(effectiveUrl, referer);
        } catch (err) {
          if (effectiveUrl !== targetUrl) {
            fetched = await fetchImagePayload(targetUrl, referer);
          } else {
            throw err;
          }
        }
        if (effectiveUrl !== targetUrl && (fetched.status !== 200 || fetched.buf.length === 0)) {
          fetched = await fetchImagePayload(targetUrl, referer);
        }
        const { status, buf, contentType } = fetched;
        const etag = `"${cacheKey.slice(0, 16)}-${buf.length}"`;
        if (status === 200 && buf.length > 0 && /^image\//i.test(contentType)) {
          const entry = { buf, contentType, etag, cachedAt: Date.now() };
          setMemImage(cacheKey, entry);
          writeDiskImageAsync(cacheKey, entry);
        }
        return { status, buf, contentType, etag };
      })().finally(() => {
        imageInflight.delete(cacheKey);
      });
      imageInflight.set(cacheKey, inflightPromise);
    }

    try {
      const result = await inflightPromise;
      if (result.status === 200 && result.buf.length > 0) {
        sendCachedImage(req, res, result);
        return;
      }
      res.writeHead(result.status, {
        'Content-Type': result.contentType,
        'Content-Length': result.buf.length,
        'Cache-Control': 'no-cache',
      });
      res.end(result.buf);
    } catch (err) {
      if (!res.headersSent) {
        const status = Number(err?.statusCode) || 502;
        res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(status === 403 ? err.message : `Image proxy error: ${err.message}`);
      }
    }
  }

  return {
    registerSession,
    getSession,
    rewriteM3u8,
    handleStreamProxy,
    handleImageProxy,
    prewarmSession,
    clearStreamCache,
    clearImageCache,
    pruneDiskImageCache,
    getImageCacheStats,
    close,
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
