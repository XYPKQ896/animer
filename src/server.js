import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createConfig } from './config.js';
import { createStore } from './db/store.js';
import { createMediaRoutes } from './routes/mediaRoutes.js';
import { createSourceRoutes } from './routes/sourceRoutes.js';
import { createUserDataRoutes } from './routes/userDataRoutes.js';
import { createBangumiService } from './services/bangumi.js';
import { createBangumiSyncService } from './services/bangumiSync.js';
import { createDanmakuService } from './services/danmaku.js';
import { handleDemoUpstream } from './services/demoUpstream.js';
import { createEpisodeWatcherService } from './services/episodeWatcher.js';
import { createExternalPlayerService } from './services/externalPlayer.js';
import { createICloudSyncService } from './services/icloudSync.js';
import { createKeychainService } from './services/keychain.js';
import { createOfflineCacheService } from './services/offlineCache.js';
import { createProxyService } from './services/proxy.js';
import { createRuleImporter } from './services/ruleImporter.js';
import { createSourceManager } from './services/sourceManager.js';
import { createSourcePatrolService } from './services/sourcePatrol.js';
import { createStatsService } from './services/stats.js';
import { createUpdaterService } from './services/updater.js';
import {
  isAllowedLocalHost,
  isAllowedLocalOrigin,
  parseRequestUrl,
  sendError,
  sendJson,
  setCorsHeaders,
  timingSafeTokenEqual,
} from './utils/http.js';
import { createLogger } from './utils/logger.js';
import { normalizeSubjectMetaRecord } from './utils/subjectMeta.js';

const STATIC_MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

const HTML_CSP = [
  "default-src 'self'",
  "script-src 'self' https://cdn.jsdelivr.net",
  "worker-src 'self' blob:",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https:",
  "media-src 'self' blob: data:",
  "connect-src 'self' blob: https://cdn.jsdelivr.net",
  "font-src 'self' data:",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join('; ');

function serveHtmlWithToken(req, res, filePath, apiToken, hasLocalHlsVendor = false) {
  let html;
  try {
    html = fs.readFileSync(filePath, 'utf8');
  } catch {
    return false;
  }
  const metaTags =
    `  <meta name="animer-token" content="${apiToken}" />\n` +
    `  <meta name="animer-hls-vendor" content="${hasLocalHlsVendor ? '1' : '0'}" />\n`;
  const injected = html.includes('</head>') ? html.replace('</head>', `${metaTags}</head>`) : `${metaTags}${html}`;
  const buf = Buffer.from(injected, 'utf8');
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': buf.length,
    'Cache-Control': 'no-store',
    'X-Frame-Options': 'DENY',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': HTML_CSP,
  });
  res.end(buf);
  return true;
}

function serveStaticFile(req, res, filePath) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return false;
  }
  if (!stat.isFile()) {
    return false;
  }
  const ext = path.extname(filePath).toLowerCase();
  const etag = `W/"${Math.trunc(stat.mtimeMs)}-${stat.size}"`;
  const noCacheExts = new Set(['.html', '.js', '.mjs', '.css', '.json']);
  const cacheControl = noCacheExts.has(ext) ? 'no-cache' : 'public, max-age=3600';

  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, {
      ETag: etag,
      'Cache-Control': cacheControl,
      'X-Content-Type-Options': 'nosniff',
    });
    res.end();
    return true;
  }

  const content = fs.readFileSync(filePath);
  res.writeHead(200, {
    'Content-Type': STATIC_MIME[ext] || 'application/octet-stream',
    'Content-Length': content.length,
    ETag: etag,
    'Cache-Control': cacheControl,
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  });
  res.end(content);
  return true;
}

function backfillCachedSubjectMeta(store) {
  if (typeof store.listCacheEntriesByPrefix !== 'function' || typeof store.upsertSubjectMeta !== 'function') {
    return 0;
  }
  let migrated = 0;
  try {
    const entries = store.listCacheEntriesByPrefix('bgm:subject:v2:');
    for (const entry of entries) {
      const id = String(entry.cacheKey || '').replace(/^bgm:subject:v2:/, '');
      const p = entry.payload;
      if (!id || !p || typeof p !== 'object') continue;
      if (typeof store.getSubjectMeta === 'function' && store.getSubjectMeta(id)) continue;
      const norm = normalizeSubjectMetaRecord({
        anime_id: id,
        title: p.title || '',
        title_cn: p.titleCn || p.title || '',
        cover: p.cover || '',
        score: p.score || 0,
        total_eps: p.totalEpisodes || 0,
        air_date: p.airDate || '',
        tags: p.tags || [],
        infobox: p.infobox || [],
        updated_at: entry.updatedAt || Date.now(),
      });
      if (norm.tags.length > 0 || norm.studios.length > 0) {
        store.upsertSubjectMeta({ ...norm, _preserveUpdatedAt: true });
        migrated += 1;
      }
    }
  } catch {
    // non-fatal startup backfill
  }
  return migrated;
}

/**
 * Creates the Animer local HTTP server, SQLite/JSON store, streaming proxy, and background services.
 *
 * @param {Record<string, any>} [overrides]
 */
export async function createAppServer(overrides = {}) {
  const config = createConfig(overrides);
  const logger = createLogger({ dataDir: config.dataDir });
  const store = createStore(config);
  const keychainService = createKeychainService(config, logger, overrides.keychainDeps || {});
  store.attachSecretStore(keychainService);

  // Backfill any legacy cached subject metadata before pruning expired SQLite api_cache rows
  backfillCachedSubjectMeta(store);
  if (typeof store.pruneExpiredCache === 'function') {
    try {
      const pruned = store.pruneExpiredCache();
      if (pruned.deletedExpired > 0 || pruned.deletedOverflow > 0) {
        logger.info(
          'db',
          `Pruned api_cache on startup: ${pruned.deletedExpired} expired, ${pruned.deletedOverflow} overflow, ${pruned.remaining} remaining`
        );
      }
    } catch {
      // ignore startup prune errors
    }
  }
  if (typeof store.optimize === 'function') {
    store.optimize();
  }

  const cachePruneTimer = setInterval(() => {
    try {
      if (typeof store.pruneExpiredCache === 'function') store.pruneExpiredCache();
      if (typeof store.optimize === 'function') store.optimize();
    } catch {
      // ignore periodic maintenance errors
    }
  }, 60 * 60 * 1000);
  cachePruneTimer?.unref?.();

  let actualOrigin = `http://${config.host}:${config.port}`;
  let boundPort = config.port;
  const getServerOrigin = () => actualOrigin;
  const checkHasLocalHlsVendor = () => fs.existsSync(path.join(config.publicDir, 'vendor', 'hls.min.js'));

  const proxyService = createProxyService(config, {
    getDemoAllowedPrefixes: () => [`${getServerOrigin()}/demo-upstream/`],
  });

  const bangumiService = createBangumiService(config, store);
  const bangumiSyncService = createBangumiSyncService(config, store, logger);
  const sourceManager = createSourceManager(config, store, proxyService, getServerOrigin);
  const ruleImporter = createRuleImporter(config, sourceManager);
  const danmakuService = createDanmakuService(config, store);
  const icloudSyncService = createICloudSyncService(config, store, sourceManager, logger);
  const externalPlayerService = createExternalPlayerService(store, config, {
    bangumiSyncService,
    icloudSyncService,
    logger,
  });
  const updaterService = createUpdaterService(config, store);
  const statsService = createStatsService(config, store, bangumiService, logger);
  const offlineCacheService = createOfflineCacheService(
    config,
    store,
    sourceManager,
    danmakuService,
    getServerOrigin,
    logger
  );
  const sourcePatrolService = createSourcePatrolService(config, store, sourceManager, logger);
  const episodeWatcherService = createEpisodeWatcherService(config, store, sourceManager, bangumiService, logger);

  await sourceManager.reload();
  sourcePatrolService.reschedule();
  episodeWatcherService.reschedule();

  const handleMediaRoutes = createMediaRoutes({
    store,
    proxyService,
    bangumiService,
    bangumiSyncService,
    danmakuService,
    externalPlayerService,
    getServerOrigin,
  });
  const handleSourceRoutes = createSourceRoutes({
    config,
    store,
    sourceManager,
    sourcePatrolService,
    ruleImporter,
    externalPlayerService,
  });
  const handleUserDataRoutes = createUserDataRoutes({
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
  });

  /**
   * @param {import('node:http').IncomingMessage} req
   * @param {import('./types/animer.d.ts').AnimerResponse} res
   * @param {URL} urlObj
   */
  async function routeApi(req, res, urlObj) {
    const { pathname, searchParams } = urlObj;
    const method = req.method || 'GET';

    // Capability-token media stream proxy (used by <video crossorigin="anonymous">, hls.js, IINA/mpv)
    if (pathname.startsWith('/api/proxy/stream/')) {
      if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
        sendError(res, 405, 'Method Not Allowed');
        return true;
      }
      await proxyService.handleStreamProxy(req, res, urlObj);
      return true;
    }

    // Local offline episode media files (used directly by <video crossorigin="anonymous"> and hls.js)
    if (pathname.startsWith('/api/offline/file/')) {
      if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
        sendError(res, 405, 'Method Not Allowed');
        return true;
      }
      const rawTail = pathname.slice('/api/offline/file/'.length);
      const parts = rawTail.split('/');
      if (parts.length !== 2 || !parts[0] || !parts[1]) {
        sendError(res, 400, '非法的离线文件路径');
        return true;
      }
      let cacheId;
      let fileName;
      try {
        cacheId = decodeURIComponent(parts[0]);
        fileName = decodeURIComponent(parts[1]);
      } catch {
        sendError(res, 400, '非法的离线路径编码');
        return true;
      }
      await offlineCacheService.serveOfflineFile(req, res, cacheId, fileName);
      return true;
    }

    // Strict Same-Origin CORS & Cross-Site Request Guard for all other /api/* routes
    const reqOrigin = String(req.headers.origin || '').trim();
    const secFetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
    if (reqOrigin && !isAllowedLocalOrigin(reqOrigin, boundPort)) {
      sendError(res, 403, '跨站请求已被安全策略拦截');
      return true;
    }
    if (secFetchSite === 'cross-site') {
      sendError(res, 403, '跨站请求已被安全策略拦截');
      return true;
    }
    if (reqOrigin) {
      res._animerCorsOrigin = reqOrigin;
      setCorsHeaders(res, { origin: reqOrigin, allowAny: false });
    }

    if (method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return true;
    }

    // Public read-only endpoints (protected by Host guard + Same-Origin guard above):
    // - GET /api/health (native Swift startup probe & CI health check)
    // - GET /api/proxy/image (<img src="..."> cannot attach custom headers; SSRF-protected internally)
    const isPublicRead =
      (pathname === '/api/health' && method === 'GET') ||
      (pathname === '/api/proxy/image' && method === 'GET');

    if (!isPublicRead) {
      const headerToken = String(req.headers['x-animer-token'] || '');
      const beaconQueryToken =
        pathname === '/api/history/progress' && method === 'POST' ? String(searchParams.get('token') || '') : '';
      const suppliedToken = headerToken || beaconQueryToken;
      if (!timingSafeTokenEqual(suppliedToken, config.apiToken)) {
        sendError(res, 401, '未授权的本地 API 请求（缺少或无效的 X-Animer-Token）');
        return true;
      }
    }

    // ---- Health & System Info ----
    if (pathname === '/api/health' && method === 'GET') {
      sendJson(res, 200, {
        ok: true,
        app: config.appName,
        version: config.version,
        platform: process.platform,
        arch: process.arch,
        storageEngine: store.engine,
        dataDir: config.dataDir,
        userSourcesDir: config.userSourcesDir,
        sourcesCount: sourceManager.listSources().length,
        hasLocalHlsVendor: checkHasLocalHlsVendor(),
      });
      return true;
    }

    if (await handleSourceRoutes(req, res, urlObj)) return true;
    if (await handleMediaRoutes(req, res, urlObj)) return true;
    if (await handleUserDataRoutes(req, res, urlObj)) return true;

    return false;
  }

  const indexHtmlPath = path.join(config.publicDir, 'index.html');

  const server = http.createServer(async (req, res) => {
    // Reject DNS rebinding / non-local Host headers before doing any work
    if (req.headers.host && !isAllowedLocalHost(req.headers.host, config.host)) {
      sendError(res, 403, 'Forbidden: invalid Host header');
      return;
    }

    const urlObj = parseRequestUrl(req);
    const { pathname } = urlObj;

    try {
      // 1. Built-in demo upstream endpoints (MP4 direct, Referer-403 HLS, fallback SVG posters)
      if (pathname.startsWith('/demo-upstream/')) {
        if (handleDemoUpstream(req, res, urlObj, config)) return;
      }

      // 2. REST API & Local Streaming Proxy
      if (pathname.startsWith('/api/')) {
        const handled = await routeApi(req, res, urlObj);
        if (!handled) {
          sendError(res, 404, `API endpoint not found: ${pathname}`);
        }
        return;
      }

      // 3. Static frontend files & SPA fallback (index.html gets per-session token, hls-vendor hint & CSP)
      const relPath = pathname === '/' ? '/index.html' : pathname;
      const safeRel = path.normalize(relPath).replace(/^(\.\.[/\\])+/, '');
      const fullPath = path.join(config.publicDir, safeRel);
      if (fullPath === indexHtmlPath && serveHtmlWithToken(req, res, indexHtmlPath, config.apiToken, checkHasLocalHlsVendor())) {
        return;
      }
      if (fullPath.startsWith(config.publicDir) && serveStaticFile(req, res, fullPath)) {
        return;
      }

      // SPA fallback (only for extensionless app routes — never serve HTML/token for missing .js/.css/assets)
      if (!path.extname(pathname) && serveHtmlWithToken(req, res, indexHtmlPath, config.apiToken, checkHasLocalHlsVendor())) {
        return;
      }

      res.writeHead(404, { 'Content-Type': 'text/plain', 'X-Content-Type-Options': 'nosniff' });
      res.end('Not found');
    } catch (err) {
      const status = Number(err?.statusCode) || 500;
      if (status >= 500) {
        logger.error('http', `${req.method || 'GET'} ${pathname} failed (${status})`, err);
      }
      if (!res.headersSent) {
        sendError(res, status, err.message || 'Internal Server Error');
      }
    }
  });

  async function start() {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(config.port, config.host, () => {
        const addr = server.address();
        boundPort = typeof addr === 'object' && addr ? addr.port : config.port;
        actualOrigin = `http://${config.host}:${boundPort}`;
        resolve();
      });
    });
    logger.info('server', `Animer v${config.version} listening on ${actualOrigin} (${store.engine}, ${process.platform}/${process.arch})`);
    return {
      origin: actualOrigin,
      port: boundPort,
      host: config.host,
    };
  }

  async function stop() {
    clearInterval(cachePruneTimer);
    logger.info('server', 'Server shutting down');
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 1500);
      server.close(() => {
        clearTimeout(timer);
        resolve();
      });
      if (typeof server.closeAllConnections === 'function') {
        server.closeAllConnections();
      }
    });
    episodeWatcherService.close();
    sourcePatrolService.close();
    offlineCacheService.close();
    externalPlayerService.close();
    icloudSyncService.close();
    proxyService.close();
    store.close();
  }

  return {
    server,
    config,
    apiToken: config.apiToken,
    logger,
    store,
    proxyService,
    bangumiService,
    bangumiSyncService,
    sourceManager,
    sourcePatrolService,
    episodeWatcherService,
    offlineCacheService,
    danmakuService,
    externalPlayerService,
    statsService,
    keychainService,
    icloudSyncService,
    start,
    stop,
    getOrigin: getServerOrigin,
  };
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(path.resolve(process.argv[1])) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
})();

if (isMain) {
  const app = await createAppServer();
  process.on('uncaughtException', (err) => {
    app.logger.error('process', `Uncaught exception: ${err?.stack || err?.message || err}`);
    console.error('[Animer uncaughtException]', err);
    setTimeout(() => process.exit(1), 120);
  });
  process.on('unhandledRejection', (reason) => {
    const errObj = /** @type {any} */ (reason);
    app.logger.error('process', `Unhandled rejection: ${errObj?.stack || errObj?.message || reason}`);
    console.error('[Animer unhandledRejection]', reason);
  });

  const info = await app.start();
  console.log(`\n  Animer local server ready -> ${info.origin}`);
  console.log(`  Storage (${app.store.engine}): ${app.store.dbPath}`);
  console.log(`  Loaded sources: ${app.sourceManager.listSources().length}\n`);

  // Softly prewarm Bangumi calendar in background so first homepage open is instant
  app.bangumiService.getCalendar(false).catch(() => {});

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await app.stop();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
