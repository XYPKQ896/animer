import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { URL } from 'node:url';
import { DEFAULT_USER_AGENT, isHttpUrl, setCorsHeaders } from '../../utils/http.js';
import { assertSafeUpstreamUrl } from '../../utils/ssrf.js';

/**
 * 2-tier cover image proxy & bounded cache:
 * - L1: In-memory LRU (120 items / 24 MB)
 * - L2: Persistent disk cache (600 items / 120 MB / 7d TTL with automatic LRU + TTL pruning)
 * - Automatically upgrades legacy low-res Bangumi thumbnails to crisp 800px HD covers.
 */
export function createImageProxy(config = {}, { getSsrfOpts, requestUpstream }) {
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
    handleImageProxy,
    clearImageCache,
    pruneDiskImageCache,
    getImageCacheStats,
    close,
  };
}
