import fs from 'node:fs';
import path from 'node:path';
import { URL } from 'node:url';
import { sanitizeHeaderMap, sendError } from '../utils/http.js';
import { assertSafeUpstreamUrl, fetchSafeUpstream } from '../utils/ssrf.js';
import { guessMediaMime, inspectMediaPlaylist } from './proxy/m3u8Rewriter.js';

const MAX_HLS_SEGMENTS = 1200;
const HLS_CONCURRENCY = 4;
const SAFE_CACHE_ID_RE = /^[a-zA-Z0-9_-]{1,96}$/;
const SAFE_FILE_NAME_RE = /^[a-zA-Z0-9._-]{1,128}$/;

export function makeOfflineCacheId(animeId, episodeNumber) {
  const safeAnime = String(animeId || '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .slice(0, 48) || 'anime';
  const epNum = Number(episodeNumber);
  const safeEp = Number.isFinite(epNum)
    ? String(epNum).replace(/[^0-9a-zA-Z_-]+/g, '_')
    : String(episodeNumber || '1').replace(/[^0-9a-zA-Z_-]+/g, '_').slice(0, 16) || '1';
  return `ep_${safeAnime}_${safeEp}`;
}

/**
 * @param {number} statusCode
 * @param {string} message
 * @returns {import('../types/animer.d.ts').HttpError}
 */
function makeHttpError(statusCode, message) {
  /** @type {import('../types/animer.d.ts').HttpError} */
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function inferSafeExtension(urlStr, fallback = '.bin') {
  try {
    const pathname = new URL(urlStr).pathname;
    const ext = path.extname(pathname).toLowerCase();
    if (/^\.[a-z0-9]{1,6}$/.test(ext)) return ext;
  } catch {
    // ignore invalid url
  }
  return fallback;
}

function mimeForOfflineFile(fileName) {
  const lower = String(fileName || '').toLowerCase();
  if (lower.endsWith('.json')) return 'application/json; charset=utf-8';
  if (lower.endsWith('.key')) return 'application/octet-stream';
  if (lower.endsWith('.m3u8')) return 'application/vnd.apple.mpegurl; charset=utf-8';
  return guessMediaMime(lower);
}

function rewritePlaylistToLocal(rawText, baseUpstreamUrl, urlToLocalFile, cacheId) {
  const toLocalUrl = (rawUri) => {
    const trimmed = String(rawUri || '').trim();
    if (!trimmed) return rawUri;
    let absUrl;
    try {
      absUrl = new URL(trimmed, baseUpstreamUrl).toString();
    } catch {
      return rawUri;
    }
    const localName = urlToLocalFile.get(absUrl);
    if (!localName) return rawUri;
    return `/api/offline/file/${encodeURIComponent(cacheId)}/${encodeURIComponent(localName)}`;
  };

  return rawText
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith('#')) {
        if (/URI="[^"]+"/i.test(trimmed)) {
          return trimmed.replace(/URI="([^"]+)"/gi, (_, uri) => `URI="${toLocalUrl(uri)}"`);
        }
        return line;
      }
      return toLocalUrl(trimmed);
    })
    .join('\n');
}

function parseByteRange(rangeHeader, fileSize) {
  if (!rangeHeader || !String(rangeHeader).startsWith('bytes=')) return null;
  const spec = String(rangeHeader).slice('bytes='.length).split(',')[0].trim();
  const dashIdx = spec.indexOf('-');
  if (dashIdx < 0) return { invalid: true };
  const startRaw = spec.slice(0, dashIdx).trim();
  const endRaw = spec.slice(dashIdx + 1).trim();

  let start;
  let end;
  if (startRaw === '') {
    const suffixLen = Number(endRaw);
    if (!Number.isFinite(suffixLen) || suffixLen <= 0) return { invalid: true };
    start = Math.max(0, fileSize - suffixLen);
    end = fileSize - 1;
  } else {
    start = Number(startRaw);
    end = endRaw === '' ? fileSize - 1 : Number(endRaw);
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start > end) {
      return { invalid: true };
    }
  }
  if (fileSize === 0 || start >= fileSize) return { invalid: true };
  end = Math.min(end, fileSize - 1);
  return { start, end };
}

export function createOfflineCacheService(config, store, sourceManager, danmakuService, getServerOrigin, logger) {
  const offlineRoot = path.resolve(path.join(config.dataDir, 'offline'));
  fs.mkdirSync(offlineRoot, { recursive: true });

  const activeJobs = new Map(); // cacheId -> { controller, promise, cancelRequested }

  const getSsrfOpts = () => ({
    allowPrivate: Boolean(config?.allowPrivateUpstream),
    allowedLocalPrefixes: [`${getServerOrigin()}/demo-upstream/`],
  });

  function resolveCacheDir(cacheId) {
    const id = String(cacheId || '').trim();
    if (!SAFE_CACHE_ID_RE.test(id)) {
      throw makeHttpError(400, '无效的离线缓存 ID');
    }
    const dir = path.resolve(offlineRoot, id);
    if (!dir.startsWith(`${offlineRoot}${path.sep}`)) {
      throw makeHttpError(403, '非法的离线缓存目录路径');
    }
    return dir;
  }

  function resolveCacheFile(cacheId, fileName) {
    const dir = resolveCacheDir(cacheId);
    const name = String(fileName || '').trim();
    if (!SAFE_FILE_NAME_RE.test(name) || name === '.' || name === '..' || name.includes('..')) {
      throw makeHttpError(400, '无效的离线文件名');
    }
    const filePath = path.resolve(dir, name);
    if (!filePath.startsWith(`${dir}${path.sep}`)) {
      throw makeHttpError(403, '非法的离线文件路径');
    }
    return filePath;
  }

  function formatOfflineItem(row) {
    if (!row) return null;
    const isReady = row.status === 'ready' && Boolean(row.entry_file);
    let progressPct = 0;
    if (isReady) {
      progressPct = 100;
    } else if (row.stream_type === 'hls' && row.total_segments > 0) {
      progressPct = Math.min(99, Math.round((row.downloaded_segments / row.total_segments) * 100));
    } else if (row.total_bytes > 0) {
      progressPct = Math.min(99, Math.round((row.downloaded_bytes / row.total_bytes) * 100));
    }
    return {
      ...row,
      progressPct,
      playUrl: isReady
        ? `/api/offline/file/${encodeURIComponent(row.cache_id)}/${encodeURIComponent(row.entry_file)}`
        : '',
      danmakuUrl:
        isReady && Number(row.danmaku_count || 0) > 0
          ? `/api/offline/${encodeURIComponent(row.cache_id)}/danmaku`
          : '',
    };
  }

  async function saveDanmakuForCache(cacheDir, { animeId, episodeNumber, animeTitle, danmakuComments, fetchDanmaku }) {
    let comments = Array.isArray(danmakuComments) ? danmakuComments : null;
    if (!comments && fetchDanmaku !== false && danmakuService?.matchAndLoad && animeTitle) {
      try {
        const res = await danmakuService.matchAndLoad({
          animeId: String(animeId || ''),
          title: animeTitle,
          titleCn: animeTitle,
          episode: Number(episodeNumber || 1),
          includeDemoFallback: false,
        });
        if (Array.isArray(res?.comments) && res.comments.length > 0) {
          comments = res.comments;
        }
      } catch {
        // Danmaku cache is best-effort
      }
    }
    if (Array.isArray(comments) && comments.length > 0) {
      const target = path.join(cacheDir, 'danmaku.json');
      await fs.promises.writeFile(
        target,
        JSON.stringify({
          savedAt: Date.now(),
          count: comments.length,
          comments,
        }),
        'utf8'
      );
      return comments.length;
    }
    return 0;
  }

  async function downloadDirectVideo(cacheId, cacheDir, targetUrl, headers, signal) {
    const ext = inferSafeExtension(targetUrl, '.mp4');
    const safeExt = ['.mp4', '.webm', '.mkv', '.mov', '.m4v'].includes(ext) ? ext : '.mp4';
    const entryFile = `video${safeExt}`;
    const finalPath = path.join(cacheDir, entryFile);
    const partPath = `${finalPath}.part`;

    const resp = await fetchSafeUpstream(targetUrl, { headers, signal }, 60000, getSsrfOpts());
    if (!resp.ok) {
      throw new Error(`上游返回 HTTP ${resp.status}`);
    }

    const totalBytes = Math.max(0, Number(resp.headers.get('content-length') || 0) || 0);
    store.upsertOfflineEpisode({
      cache_id: cacheId,
      total_bytes: totalBytes,
      downloaded_bytes: 0,
      entry_file: entryFile,
    });

    const out = fs.createWriteStream(partPath);
    let downloadedBytes = 0;
    let lastUpdateAt = 0;

    try {
      if (resp.body && typeof resp.body[Symbol.asyncIterator] === 'function') {
        for await (const chunk of resp.body) {
          if (signal.aborted) {
            throw new Error('下载已取消');
          }
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          if (!out.write(buf)) {
            await new Promise((resolve, reject) => {
              out.once('drain', () => resolve(undefined));
              out.once('error', reject);
            });
          }
          downloadedBytes += buf.length;
          const now = Date.now();
          if (now - lastUpdateAt >= 350) {
            lastUpdateAt = now;
            store.upsertOfflineEpisode({
              cache_id: cacheId,
              downloaded_bytes: downloadedBytes,
              total_bytes: Math.max(totalBytes, downloadedBytes),
            });
          }
        }
      } else {
        const buf = Buffer.from(await resp.arrayBuffer());
        out.write(buf);
        downloadedBytes = buf.length;
      }

      await new Promise((resolve, reject) => {
        out.on('finish', () => resolve(undefined));
        out.on('error', reject);
        out.end();
      });

      await fs.promises.rename(partPath, finalPath);
      return {
        entryFile,
        totalBytes: downloadedBytes,
        downloadedBytes,
        totalSegments: 1,
        downloadedSegments: 1,
      };
    } catch (err) {
      try {
        out.destroy();
      } catch {
        // ignore
      }
      try {
        if (fs.existsSync(partPath)) fs.unlinkSync(partPath);
      } catch {
        // ignore
      }
      throw err;
    }
  }

  async function downloadHlsStream(cacheId, cacheDir, initialUrl, headers, signal) {
    let playlistUrl = initialUrl;
    const fetchText = async (u) => {
      const r = await fetchSafeUpstream(u, { headers, signal }, 20000, getSsrfOpts());
      if (!r.ok) throw new Error(`拉取播放列表失败 (HTTP ${r.status})`);
      return r.text();
    };

    let rawPlaylist = await fetchText(playlistUrl);
    let info = inspectMediaPlaylist(rawPlaylist, playlistUrl);
    if (info.isMaster && info.bestVariantUrl) {
      playlistUrl = info.bestVariantUrl;
      rawPlaylist = await fetchText(playlistUrl);
      info = inspectMediaPlaylist(rawPlaylist, playlistUrl);
    }

    if (!info.segments || info.segments.length === 0) {
      throw new Error('HLS 播放列表未包含可缓存的媒体分片');
    }
    if (info.segments.length > MAX_HLS_SEGMENTS) {
      throw new Error(`HLS 分片数 (${info.segments.length}) 超过单集离线缓存上限 (${MAX_HLS_SEGMENTS})`);
    }

    const urlToLocalFile = new Map();
    const downloadTasks = [];

    info.auxUrls.forEach((u, idx) => {
      const ext = inferSafeExtension(u, '.bin');
      const localName = `aux_${idx}${ext}`;
      urlToLocalFile.set(u, localName);
      downloadTasks.push({ url: u, localName, isSegment: false });
    });

    info.segments.forEach((u, idx) => {
      if (urlToLocalFile.has(u)) return;
      const ext = inferSafeExtension(u, '.ts');
      const localName = `seg_${String(idx).padStart(4, '0')}${ext}`;
      urlToLocalFile.set(u, localName);
      downloadTasks.push({ url: u, localName, isSegment: true });
    });

    const totalSegments = info.segments.length;
    store.upsertOfflineEpisode({
      cache_id: cacheId,
      stream_type: 'hls',
      total_segments: totalSegments,
      downloaded_segments: 0,
      entry_file: 'playlist.m3u8',
    });

    let downloadedBytes = 0;
    let downloadedSegments = 0;
    let nextIdx = 0;

    async function worker() {
      while (nextIdx < downloadTasks.length) {
        if (signal.aborted) throw new Error('下载已取消');
        const current = downloadTasks[nextIdx++];
        const r = await fetchSafeUpstream(current.url, { headers, signal }, 25000, getSsrfOpts());
        if (!r.ok) {
          throw new Error(`分片下载失败 (${current.localName}: HTTP ${r.status})`);
        }
        const buf = Buffer.from(await r.arrayBuffer());
        if (signal.aborted) throw new Error('下载已取消');
        await fs.promises.writeFile(path.join(cacheDir, current.localName), buf, { signal });
        if (signal.aborted) throw new Error('下载已取消');
        downloadedBytes += buf.length;
        if (current.isSegment) {
          downloadedSegments += 1;
          if (downloadedSegments % 2 === 0 || downloadedSegments === totalSegments) {
            store.upsertOfflineEpisode({
              cache_id: cacheId,
              downloaded_segments: downloadedSegments,
              downloaded_bytes: downloadedBytes,
              total_bytes: downloadedBytes,
            });
          }
        }
      }
    }

    const concurrency = Math.min(HLS_CONCURRENCY, Math.max(1, downloadTasks.length));
    await Promise.all(Array.from({ length: concurrency }, () => worker()));

    if (signal.aborted) throw new Error('下载已取消');
    const localPlaylist = rewritePlaylistToLocal(rawPlaylist, playlistUrl, urlToLocalFile, cacheId);
    const playlistBuf = Buffer.from(localPlaylist, 'utf8');
    await fs.promises.writeFile(path.join(cacheDir, 'playlist.m3u8'), playlistBuf, { signal });
    downloadedBytes += playlistBuf.length;

    return {
      entryFile: 'playlist.m3u8',
      totalBytes: downloadedBytes,
      downloadedBytes,
      totalSegments,
      downloadedSegments: totalSegments,
    };
  }

  async function startDownload(params = {}) {
    const animeId = String(params.animeId || '').trim();
    const episodeNumber = Number(params.episodeNumber);
    if (!animeId || !Number.isFinite(episodeNumber)) {
      throw makeHttpError(400, '缺少 animeId 或有效的 episodeNumber');
    }

    const cacheId = makeOfflineCacheId(animeId, episodeNumber);
    if (activeJobs.has(cacheId)) {
      const existing = store.getOfflineEpisode(cacheId);
      return { item: formatOfflineItem(existing), alreadyRunning: true };
    }

    let targetUrl = String(params.rawUrl || '').trim();
    let headers = sanitizeHeaderMap(params.headers || {});
    let streamType = String(params.streamType || '').trim().toLowerCase();
    let sourceName = String(params.sourceName || '').trim();

    if (!targetUrl && params.sourceId && params.episodeUrl) {
      const resolved = await sourceManager.resolveStream(params.sourceId, params.episodeUrl);
      if (resolved?.needsWebviewSniff) {
        throw makeHttpError(400, '该播放页需嗅探出真实直链后才可离线缓存，请先开始播放再点击缓存');
      }
      if (!resolved?.rawUrl) {
        throw makeHttpError(400, '未能解析出可离线缓存的视频流地址');
      }
      targetUrl = resolved.rawUrl;
      headers = sanitizeHeaderMap({ ...(resolved.headers || {}), ...headers });
      streamType = streamType || resolved.type || '';
      sourceName = sourceName || resolved.sourceName || '';
    }

    if (!targetUrl) {
      throw makeHttpError(400, '缺少可缓存的视频流地址 (rawUrl 或 sourceId + episodeUrl)');
    }

    // Validate SSRF synchronously before spawning background worker
    await assertSafeUpstreamUrl(targetUrl, getSsrfOpts());

    const isHls = streamType === 'hls' || /\.m3u8(\?|$|#)/i.test(targetUrl);
    const normalizedType = isHls ? 'hls' : streamType || 'mp4';

    const cacheDir = resolveCacheDir(cacheId);
    fs.rmSync(cacheDir, { recursive: true, force: true });
    fs.mkdirSync(cacheDir, { recursive: true });

    const initialRow = store.upsertOfflineEpisode({
      cache_id: cacheId,
      anime_id: animeId,
      episode_number: episodeNumber,
      anime_title: String(params.animeTitle || ''),
      episode_title: String(params.episodeTitle || `第 ${episodeNumber} 话`),
      cover: String(params.cover || ''),
      source_name: sourceName,
      stream_type: normalizedType,
      status: 'downloading',
      total_bytes: 0,
      downloaded_bytes: 0,
      total_segments: 0,
      downloaded_segments: 0,
      danmaku_count: 0,
      entry_file: '',
      error_message: '',
    });

    const controller = new AbortController();
    const job = { controller, cancelRequested: false, promise: null };

    job.promise = (async () => {
      try {
        const result = isHls
          ? await downloadHlsStream(cacheId, cacheDir, targetUrl, headers, controller.signal)
          : await downloadDirectVideo(cacheId, cacheDir, targetUrl, headers, controller.signal);

        if (job.cancelRequested || controller.signal.aborted) {
          throw new Error('下载已取消');
        }

        const danmakuCount = await saveDanmakuForCache(cacheDir, {
          animeId,
          episodeNumber,
          animeTitle: params.animeTitle || '',
          danmakuComments: params.danmakuComments,
          fetchDanmaku: params.fetchDanmaku,
        });

        const saved = store.upsertOfflineEpisode({
          cache_id: cacheId,
          status: 'ready',
          entry_file: result.entryFile,
          total_bytes: result.totalBytes,
          downloaded_bytes: result.downloadedBytes,
          total_segments: result.totalSegments,
          downloaded_segments: result.downloadedSegments,
          danmaku_count: danmakuCount,
          error_message: '',
        });
        logger?.info?.(
          'offline',
          `Cached ${cacheId} (${normalizedType}, ${result.downloadedBytes} bytes, ${danmakuCount} danmaku)`
        );
        return formatOfflineItem(saved);
      } catch (err) {
        if (job.cancelRequested || controller.signal.aborted) {
          fs.rmSync(cacheDir, { recursive: true, force: true });
          store.deleteOfflineEpisode(cacheId);
          return null;
        }
        logger?.warn?.('offline', `Failed caching ${cacheId}: ${err.message}`);
        const failed = store.upsertOfflineEpisode({
          cache_id: cacheId,
          status: 'error',
          error_message: err.message || '离线缓存失败',
        });
        return formatOfflineItem(failed);
      } finally {
        activeJobs.delete(cacheId);
      }
    })();

    activeJobs.set(cacheId, job);
    return { item: formatOfflineItem(initialRow), alreadyRunning: false };
  }

  async function waitForDownload(cacheId) {
    const job = activeJobs.get(cacheId);
    if (job?.promise) {
      await job.promise;
    }
    return formatOfflineItem(store.getOfflineEpisode(cacheId));
  }

  function cancelDownload(cacheId) {
    const id = String(cacheId || '').trim();
    const job = activeJobs.get(id);
    if (job) {
      job.cancelRequested = true;
      try {
        job.controller.abort();
      } catch {
        // ignore
      }
    }
    try {
      const cacheDir = resolveCacheDir(id);
      fs.rmSync(cacheDir, { recursive: true, force: true });
    } catch {
      // ignore invalid id cleanup
    }
    const deleted = store.deleteOfflineEpisode(id);
    return { cancelled: Boolean(job), deleted, cacheId: id };
  }

  function deleteCache(cacheId) {
    return cancelDownload(cacheId);
  }

  function listOffline({ animeId = '' } = {}) {
    const rows = store.listOfflineEpisodes(animeId);
    const items = [];
    let readyCount = 0;
    let downloadingCount = 0;
    let totalBytes = 0;

    for (const row of rows) {
      let current = row;
      if (current.status === 'downloading' && !activeJobs.has(current.cache_id)) {
        current = store.upsertOfflineEpisode({
          cache_id: current.cache_id,
          status: 'error',
          error_message: '下载已中断，请重新缓存',
        });
      } else if (current.status === 'ready') {
        let exists = false;
        try {
          if (current.entry_file) {
            const p = resolveCacheFile(current.cache_id, current.entry_file);
            exists = fs.existsSync(p) && fs.statSync(p).isFile();
          }
        } catch {
          exists = false;
        }
        if (!exists) {
          store.deleteOfflineEpisode(current.cache_id);
          continue;
        }
      }

      if (current.status === 'ready') {
        readyCount += 1;
        totalBytes += Number(current.downloaded_bytes || current.total_bytes || 0);
      } else if (current.status === 'downloading') {
        downloadingCount += 1;
      }
      items.push(formatOfflineItem(current));
    }

    return {
      items,
      readyCount,
      downloadingCount,
      totalBytes,
    };
  }

  function getReadyEpisode(animeId, episodeNumber) {
    const row = store.getOfflineEpisodeByAnimeEp(animeId, episodeNumber);
    if (!row || row.status !== 'ready' || !row.entry_file) return null;
    try {
      const filePath = resolveCacheFile(row.cache_id, row.entry_file);
      if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
        store.deleteOfflineEpisode(row.cache_id);
        return null;
      }
    } catch {
      return null;
    }
    return formatOfflineItem(row);
  }

  function getOfflineDanmaku(cacheId) {
    const filePath = resolveCacheFile(cacheId, 'danmaku.json');
    if (!fs.existsSync(filePath)) {
      return { cacheId, count: 0, comments: [] };
    }
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const comments = Array.isArray(parsed?.comments) ? parsed.comments : [];
    return { cacheId, count: comments.length, comments };
  }

  async function serveOfflineFile(req, res, cacheId, fileName) {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
        'Access-Control-Allow-Headers': 'Range',
      });
      res.end();
      return;
    }

    let filePath;
    try {
      filePath = resolveCacheFile(cacheId, fileName);
    } catch (err) {
      sendError(res, err.statusCode || 400, err.message);
      return;
    }

    let stat;
    try {
      stat = fs.statSync(filePath);
    } catch {
      sendError(res, 404, '离线缓存文件不存在');
      return;
    }
    if (!stat.isFile()) {
      sendError(res, 404, '离线缓存文件不存在');
      return;
    }

    const totalSize = stat.size;
    const baseHeaders = {
      'Content-Type': mimeForOfflineFile(fileName),
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'private, max-age=3600',
      'Access-Control-Allow-Origin': '*',
      'X-Content-Type-Options': 'nosniff',
    };

    const rangeHeader = req.headers.range;
    if (rangeHeader) {
      const parsed = parseByteRange(rangeHeader, totalSize);
      if (!parsed || parsed.invalid) {
        res.writeHead(416, {
          ...baseHeaders,
          'Content-Range': `bytes */${totalSize}`,
        });
        res.end();
        return;
      }
      const chunkLength = parsed.end - parsed.start + 1;
      res.writeHead(206, {
        ...baseHeaders,
        'Content-Range': `bytes ${parsed.start}-${parsed.end}/${totalSize}`,
        'Content-Length': chunkLength,
      });
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      const stream = fs.createReadStream(filePath, { start: parsed.start, end: parsed.end });
      stream.on('error', () => {
        if (!res.headersSent) sendError(res, 500, '读取离线文件失败');
        else res.destroy();
      });
      stream.pipe(res);
      return;
    }

    res.writeHead(200, {
      ...baseHeaders,
      'Content-Length': totalSize,
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    const stream = fs.createReadStream(filePath);
    stream.on('error', () => {
      if (!res.headersSent) sendError(res, 500, '读取离线文件失败');
      else res.destroy();
    });
    stream.pipe(res);
  }

  function close() {
    for (const job of activeJobs.values()) {
      job.cancelRequested = true;
      try {
        job.controller.abort();
      } catch {
        // ignore
      }
    }
    activeJobs.clear();
  }

  return {
    offlineRoot,
    makeOfflineCacheId,
    startDownload,
    waitForDownload,
    cancelDownload,
    deleteCache,
    listOffline,
    getReadyEpisode,
    getOfflineDanmaku,
    serveOfflineFile,
    close,
  };
}
