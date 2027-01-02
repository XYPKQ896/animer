import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readBinaryBody, readJsonBody, sendError, sendJson } from '../utils/http.js';

function resolveScreenshotDirectory(config, store) {
  const settings = store.getSettings();
  const custom = String(settings.screenshotDir || '').trim();
  if (custom) {
    const expanded = custom.startsWith('~/') ? path.join(os.homedir(), custom.slice(2)) : custom;
    return path.resolve(expanded);
  }
  const picturesDir = path.join(os.homedir(), 'Pictures');
  if (process.platform === 'darwin' && fs.existsSync(picturesDir)) {
    return path.join(picturesDir, 'Animer');
  }
  return path.join(config.dataDir, 'screenshots');
}

function isPngBuffer(buf) {
  return (
    Buffer.isBuffer(buf) &&
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  );
}

/**
 * Creates REST handlers for favorites, watch history, settings, updates, screenshots, offline cache,
 * stats, diagnostics, keychain, iCloud sync, and the in-app updater.
 *
 * @param {{ config: import('../types/animer.d.ts').AnimerConfig, store: import('../types/animer.d.ts').AnimerStore, logger: import('../types/animer.d.ts').Logger, proxyService: import('../types/animer.d.ts').ProxyService, sourceManager: any, sourcePatrolService: any, episodeWatcherService: any, offlineCacheService: any, bangumiSyncService: any, statsService: any, keychainService: any, icloudSyncService: any, externalPlayerService: import('../types/animer.d.ts').ExternalPlayerService, updaterService: import('../types/animer.d.ts').UpdaterService }} deps
 * @returns {import('../types/animer.d.ts').RouteHandler}
 */
export function createUserDataRoutes({
  config,
  store,
  logger,
  proxyService,
  sourceManager,
  sourcePatrolService,
  episodeWatcherService,
  offlineCacheService,
  bangumiSyncService,
  statsService,
  keychainService,
  icloudSyncService,
  externalPlayerService,
  updaterService,
}) {
  return async function handleUserDataRoutes(req, res, urlObj) {
    const { pathname, searchParams } = urlObj;
    const method = req.method || 'GET';

    // ---- Local Data: Favorites ----
    if (pathname === '/api/favorites' && method === 'GET') {
      const status = searchParams.get('status') || 'all';
      sendJson(res, 200, { items: store.listFavorites(status) });
      return true;
    }
    if (pathname === '/api/favorites' && method === 'POST') {
      const body = await readJsonBody(req);
      if (!body.anime_id) {
        sendError(res, 400, '缺少 anime_id');
        return true;
      }
      const saved = store.upsertFavorite(body);
      bangumiSyncService.maybeAutoPushFavorite(saved.anime_id, saved.status);
      icloudSyncService.scheduleAutoBackup('favorite-updated');
      sendJson(res, 200, { item: saved });
      return true;
    }
    const favMatch = /^\/api\/favorites\/([^/]+)$/.exec(pathname);
    if (favMatch && method === 'DELETE') {
      const deleted = store.deleteFavorite(decodeURIComponent(favMatch[1]));
      sendJson(res, 200, { deleted });
      return true;
    }

    // ---- Local Data: Watch History & Resume ----
    if (pathname === '/api/history' && method === 'GET') {
      const limit = Math.min(200, Math.max(1, Number(searchParams.get('limit') || 60)));
      const latestPerAnime = searchParams.get('latestPerAnime') === '1';
      sendJson(res, 200, { items: store.listHistory(limit, latestPerAnime) });
      return true;
    }
    if (pathname === '/api/history' && method === 'DELETE') {
      store.clearHistory();
      sendJson(res, 200, { cleared: true });
      return true;
    }
    if (pathname === '/api/history/progress' && method === 'POST') {
      const body = await readJsonBody(req);
      if (!body.anime_id || body.episode_number === undefined) {
        sendError(res, 400, '缺少 anime_id 或 episode_number');
        return true;
      }
      const saved = store.upsertProgress(body);
      if (Number(saved.duration_sec || 0) > 30 && Number(saved.position_sec || 0) / Number(saved.duration_sec) >= 0.85) {
        bangumiSyncService.maybeAutoPushEpisode(saved.anime_id, saved.episode_number);
      }
      icloudSyncService.scheduleAutoBackup('progress-updated');
      sendJson(res, 200, { item: saved });
      return true;
    }
    const histMatch = /^\/api\/history\/([^/]+)$/.exec(pathname);
    if (histMatch && method === 'GET') {
      const animeId = decodeURIComponent(histMatch[1]);
      sendJson(res, 200, { items: store.getAnimeProgress(animeId) });
      return true;
    }
    if (histMatch && method === 'DELETE') {
      const animeId = decodeURIComponent(histMatch[1]);
      const ep = searchParams.get('episode');
      const deleted = store.deleteHistoryItem(animeId, ep !== null ? Number(ep) : null);
      sendJson(res, 200, { deleted });
      return true;
    }

    // ---- Settings, Cache & Backup ----
    if (pathname === '/api/settings' && method === 'GET') {
      sendJson(res, 200, {
        settings: store.getSettings(),
        dataDir: config.dataDir,
        dbPath: store.dbPath,
        storageEngine: store.engine,
      });
      return true;
    }
    if (pathname === '/api/settings' && method === 'PATCH') {
      const body = await readJsonBody(req);
      const updated = store.updateSettings(body);
      if (Object.prototype.hasOwnProperty.call(body, 'allowScriptPlugins')) {
        await sourceManager.reload();
      }
      if (
        Object.prototype.hasOwnProperty.call(body, 'sourcePatrolEnabled') ||
        Object.prototype.hasOwnProperty.call(body, 'sourcePatrolIntervalMinutes')
      ) {
        sourcePatrolService?.reschedule?.();
      }
      if (
        Object.prototype.hasOwnProperty.call(body, 'episodeWatchEnabled') ||
        Object.prototype.hasOwnProperty.call(body, 'episodeWatchIntervalMinutes')
      ) {
        episodeWatcherService?.reschedule?.();
      }
      icloudSyncService.scheduleAutoBackup('settings-updated');
      sendJson(res, 200, { settings: updated });
      return true;
    }

    // ---- Episode Update Watcher & Notifications ----
    if (pathname === '/api/updates/episodes' && method === 'GET') {
      const consume = searchParams.get('consume') === '1';
      sendJson(res, 200, episodeWatcherService.getStatus({ consume }));
      return true;
    }
    if (pathname === '/api/updates/episodes/check' && method === 'POST') {
      const body = await readJsonBody(req);
      const data = await episodeWatcherService.checkNow({
        force: body.force !== false,
        animeIds: Array.isArray(body.animeIds) ? body.animeIds : null,
      });
      sendJson(res, 200, { ok: true, ...data });
      return true;
    }
    if (pathname === '/api/updates/episodes/test' && method === 'POST') {
      const favs = store.listFavorites('watching');
      const sample = favs[0] || null;
      const animeId = sample ? String(sample.anime_id) : '400602';
      const animeTitle = sample ? sample.title_cn || sample.title || '葬送的芙莉莲' : '葬送的芙莉莲';
      sendJson(res, 200, {
        ok: true,
        notification: {
          id: `ep-test-${Date.now()}`,
          animeId,
          animeTitle,
          episode: 1,
          sourceId: '',
          routeName: '',
          title: `${animeTitle} · 测试通知`,
          subtitle: '追番更新通知已就绪',
          body: '点击此通知将自动聚焦 Animer 窗口并直达播放页',
          isTest: true,
        },
      });
      return true;
    }
    const epSeenMatch = /^\/api\/updates\/episodes\/([^/]+)\/seen$/.exec(pathname);
    if (epSeenMatch && method === 'POST') {
      const targetAnimeId = decodeURIComponent(epSeenMatch[1]);
      const body = await readJsonBody(req);
      const resData = episodeWatcherService.markSeen(
        targetAnimeId,
        body.episode !== undefined ? Number(body.episode) : null
      );
      sendJson(res, 200, resData);
      return true;
    }

    // ---- Screenshot Local Disk Save ----
    if (pathname === '/api/screenshots/save' && method === 'POST') {
      const buf = await readBinaryBody(req, 24 * 1024 * 1024);
      if (!isPngBuffer(buf)) {
        sendError(res, 400, '截图数据无效（仅支持标准 PNG 图片）');
        return true;
      }
      const rawName = req.headers['x-filename'] || searchParams.get('filename') || `animer-shot-${Date.now()}.png`;
      let decodedName = `animer-shot-${Date.now()}.png`;
      try {
        decodedName = decodeURIComponent(String(rawName));
      } catch {
        decodedName = String(rawName);
      }
      const baseName = path
        .basename(decodedName)
        .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
        .replace(/^\.+/, '')
        .slice(0, 120);
      const safeName = baseName.toLowerCase().endsWith('.png') ? baseName : `${baseName || `animer-${Date.now()}`}.png`;
      const targetDir = resolveScreenshotDirectory(config, store);
      fs.mkdirSync(targetDir, { recursive: true });
      const targetPath = path.resolve(targetDir, safeName);
      if (!targetPath.startsWith(`${path.resolve(targetDir)}${path.sep}`)) {
        sendError(res, 400, '非法的截图文件路径');
        return true;
      }
      const tmpPath = `${targetPath}.tmp`;
      fs.writeFileSync(tmpPath, buf);
      fs.renameSync(tmpPath, targetPath);
      logger?.info?.('screenshot', `Saved screenshot ${safeName} (${buf.length} bytes)`);
      sendJson(res, 200, {
        ok: true,
        fileName: safeName,
        filePath: targetPath,
        dir: targetDir,
        bytes: buf.length,
      });
      return true;
    }
    if (pathname === '/api/screenshots/open-dir' && method === 'POST') {
      const targetDir = resolveScreenshotDirectory(config, store);
      fs.mkdirSync(targetDir, { recursive: true });
      sendJson(res, 200, externalPlayerService.revealDirectory(targetDir));
      return true;
    }

    // ---- Per-Anime OP / ED Skip Markers ----
    const skipMarkerMatch = /^\/api\/anime\/([^/]+)\/skip-markers$/.exec(pathname);
    if (skipMarkerMatch) {
      const animeId = decodeURIComponent(skipMarkerMatch[1]);
      if (method === 'GET') {
        sendJson(res, 200, { markers: store.getAnimeSkipMarkers(animeId) });
        return true;
      }
      if (method === 'PUT') {
        const body = await readJsonBody(req);
        const saved = store.upsertAnimeSkipMarkers({
          anime_id: animeId,
          op_start: body.op_start ?? body.opStart ?? 0,
          op_end: body.op_end ?? body.opEnd ?? 0,
          ed_start: body.ed_start ?? body.edStart ?? 0,
          ed_duration: body.ed_duration ?? body.edDuration ?? 0,
          auto_skip_op: body.auto_skip_op ?? body.autoSkipOp ?? false,
          auto_skip_ed: body.auto_skip_ed ?? body.autoSkipEd ?? false,
        });
        icloudSyncService.scheduleAutoBackup('skip-markers-updated');
        sendJson(res, 200, { ok: true, markers: saved });
        return true;
      }
      if (method === 'DELETE') {
        const deleted = store.deleteAnimeSkipMarkers(animeId);
        icloudSyncService.scheduleAutoBackup('skip-markers-deleted');
        sendJson(res, 200, { ok: true, deleted });
        return true;
      }
    }

    // ---- Offline Episode Cache ----
    if (pathname === '/api/offline' && method === 'GET') {
      const animeId = searchParams.get('animeId') || '';
      sendJson(res, 200, offlineCacheService.listOffline({ animeId }));
      return true;
    }
    if (pathname === '/api/offline/download' && method === 'POST') {
      const body = await readJsonBody(req);
      const data = await offlineCacheService.startDownload({
        animeId: body.animeId,
        episodeNumber: body.episodeNumber,
        animeTitle: body.animeTitle || '',
        episodeTitle: body.episodeTitle || '',
        cover: body.cover || '',
        sourceId: body.sourceId || '',
        sourceName: body.sourceName || '',
        episodeUrl: body.episodeUrl || '',
        rawUrl: body.rawUrl || '',
        streamType: body.streamType || '',
        headers: body.headers || {},
        danmakuComments: Array.isArray(body.danmakuComments) ? body.danmakuComments : undefined,
        fetchDanmaku: body.fetchDanmaku !== false,
      });
      sendJson(res, 200, { ok: true, ...data });
      return true;
    }
    const offlineActionMatch = /^\/api\/offline\/([^/]+)(?:\/([^/]+))?$/.exec(pathname);
    if (offlineActionMatch) {
      const cacheId = decodeURIComponent(offlineActionMatch[1]);
      const action = offlineActionMatch[2] || '';
      if (action === 'cancel' && method === 'POST') {
        sendJson(res, 200, { ok: true, ...offlineCacheService.cancelDownload(cacheId) });
        return true;
      }
      if (action === 'danmaku' && method === 'GET') {
        sendJson(res, 200, offlineCacheService.getOfflineDanmaku(cacheId));
        return true;
      }
      if (!action && method === 'DELETE') {
        sendJson(res, 200, { ok: true, ...offlineCacheService.deleteCache(cacheId) });
        return true;
      }
    }

    // ---- Watch Statistics (Anime Wrapped) ----
    if (pathname === '/api/stats' && method === 'GET') {
      const range = searchParams.get('range') || 'year';
      const enrich = searchParams.get('enrich') === '1';
      const data = await statsService.getWatchStats({ range, enrich });
      sendJson(res, 200, data);
      return true;
    }

    // ---- macOS Keychain Credential Protection ----
    if (pathname === '/api/security/keychain' && method === 'GET') {
      sendJson(res, 200, keychainService.getStatus(store));
      return true;
    }
    if (pathname === '/api/security/keychain' && method === 'POST') {
      const body = await readJsonBody(req);
      const status = keychainService.setEnabled(store, Boolean(body.enabled));
      sendJson(res, 200, { ok: true, ...status });
      return true;
    }

    // ---- iCloud Drive Backup & Cross-Mac Sync ----
    if (pathname === '/api/icloud/status' && method === 'GET') {
      sendJson(res, 200, icloudSyncService.getStatus());
      return true;
    }
    if (pathname === '/api/icloud/backup' && method === 'POST') {
      const result = icloudSyncService.backupNow({ reason: 'manual' });
      sendJson(res, 200, result);
      return true;
    }
    if (pathname === '/api/icloud/restore' && method === 'POST') {
      const body = await readJsonBody(req);
      const result = await icloudSyncService.restoreBackup({
        snapshotName: body.snapshotName || '',
        mode: body.mode || 'merge',
        ...(body.allowScriptSources !== undefined ? { allowScriptSources: Boolean(body.allowScriptSources) } : {}),
      });
      sendJson(res, 200, result);
      return true;
    }
    if (pathname === '/api/icloud/open-dir' && method === 'POST') {
      const target = icloudSyncService.resolveSyncTarget();
      if (!target.available) {
        sendError(res, 400, target.reason || 'iCloud 同步目录不可用');
        return true;
      }
      fs.mkdirSync(target.syncDir, { recursive: true });
      sendJson(res, 200, externalPlayerService.revealDirectory(target.syncDir));
      return true;
    }
    if (pathname === '/api/cache/clear' && method === 'POST') {
      const body = await readJsonBody(req);
      const prefix = body.prefix || '';
      store.clearCache(prefix);
      if (!prefix || prefix === 'image:') {
        proxyService.clearImageCache();
      }
      if (!prefix || prefix === 'stream:') {
        proxyService.clearStreamCache();
      }
      if (!prefix || prefix === 'source:') {
        sourceManager.clearRuntimeCache();
      }
      sendJson(res, 200, { cleared: true });
      return true;
    }
    if (pathname === '/api/data/export' && method === 'GET') {
      sendJson(res, 200, store.exportAll());
      return true;
    }
    if (pathname === '/api/data/import' && method === 'POST') {
      const body = await readJsonBody(req);
      store.importAll(body);
      sendJson(res, 200, { imported: true });
      return true;
    }

    // ---- Diagnostics & Persistent Logs ----
    if (pathname === '/api/diagnostics' && method === 'GET') {
      const linesParam = Math.min(500, Math.max(20, Number(searchParams.get('lines') || 160)));
      const tail = logger.readTail(linesParam);
      const imageCache = await proxyService.getImageCacheStats();
      const apiCache = typeof store.getCacheStats === 'function' ? store.getCacheStats() : null;
      sendJson(res, 200, {
        version: config.version,
        platform: process.platform,
        arch: process.arch,
        uptimeSec: Math.round(process.uptime()),
        memoryRssMb: Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(1)),
        storageEngine: store.engine,
        logPath: tail.logPath,
        logDir: tail.logDir,
        logFileSize: tail.fileSize,
        recentLogs: tail.lines,
        imageCache,
        apiCache,
      });
      return true;
    }
    if (pathname === '/api/diagnostics/open-logs' && method === 'POST') {
      if (logger.logDir) {
        fs.mkdirSync(logger.logDir, { recursive: true });
      }
      sendJson(res, 200, externalPlayerService.revealDirectory(logger.logDir));
      return true;
    }
    if (pathname === '/api/diagnostics/clear-logs' && method === 'POST') {
      logger.clearLogs();
      logger.info('diagnostics', 'Log files cleared by user');
      sendJson(res, 200, { cleared: true });
      return true;
    }

    // ---- In-App Self-Updater ----
    if (pathname === '/api/update/status' && method === 'GET') {
      sendJson(res, 200, updaterService.getStatus());
      return true;
    }
    if (pathname === '/api/update/check' && method === 'POST') {
      const body = await readJsonBody(req);
      const status = await updaterService.checkForUpdates({
        manifestUrl: body.manifestUrl,
        repo: body.repo,
        mirrorPrefix: body.mirrorPrefix,
      });
      sendJson(res, 200, status);
      return true;
    }
    if (pathname === '/api/update/download' && method === 'POST') {
      const body = await readJsonBody(req);
      const status = await updaterService.downloadAndStage({
        downloadUrl: body.downloadUrl,
        assetName: body.assetName,
        expectedSha256: body.expectedSha256,
        preferFull: Boolean(body.preferFull),
      });
      sendJson(res, 200, status);
      return true;
    }
    if (pathname === '/api/update/upload' && method === 'POST') {
      const buf = await readBinaryBody(req);
      const rawHeaderName = req.headers['x-filename'] || searchParams.get('filename') || 'animer-update.zip';
      let fileName = 'animer-update.zip';
      try {
        fileName = decodeURIComponent(String(rawHeaderName));
      } catch {
        fileName = String(rawHeaderName);
      }
      const status = updaterService.stageUploadedBuffer(buf, fileName);
      sendJson(res, 200, status);
      return true;
    }
    if (pathname === '/api/update/apply' && method === 'POST') {
      const body = await readJsonBody(req);
      const result = updaterService.applyStagedUpdate({ dryRun: Boolean(body.dryRun) });
      sendJson(res, 200, result);
      return true;
    }

    return false;
  };
}
