import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createConfig } from './config.js';
import { createStore } from './db/store.js';
import { createBangumiService } from './services/bangumi.js';
import { createBangumiSyncService } from './services/bangumiSync.js';
import { createDanmakuService } from './services/danmaku.js';
import { handleDemoUpstream } from './services/demoUpstream.js';
import { createExternalPlayerService } from './services/externalPlayer.js';
import { createICloudSyncService } from './services/icloudSync.js';
import { createKeychainService } from './services/keychain.js';
import { createProxyService } from './services/proxy.js';
import { createRuleImporter } from './services/ruleImporter.js';
import { createSourceManager } from './services/sourceManager.js';
import { createStatsService } from './services/stats.js';
import { createUpdaterService } from './services/updater.js';
import { createLogger } from './utils/logger.js';
import {
  isAllowedLocalHost,
  isAllowedLocalOrigin,
  parseRequestUrl,
  readBinaryBody,
  readJsonBody,
  readTextBody,
  sendError,
  sendJson,
  setCorsHeaders,
  timingSafeTokenEqual,
} from './utils/http.js';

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

function serveHtmlWithToken(req, res, filePath, apiToken) {
  let html;
  try {
    html = fs.readFileSync(filePath, 'utf8');
  } catch {
    return false;
  }
  const metaTag = `  <meta name="animer-token" content="${apiToken}" />\n`;
  const injected = html.includes('</head>') ? html.replace('</head>', `${metaTag}</head>`) : `${metaTag}${html}`;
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

export async function createAppServer(overrides = {}) {
  const config = createConfig(overrides);
  const logger = createLogger({ dataDir: config.dataDir });
  const store = createStore(config);
  const keychainService = createKeychainService(config, logger, overrides.keychainDeps || {});
  store.attachSecretStore(keychainService);

  let actualOrigin = `http://${config.host}:${config.port}`;
  let boundPort = config.port;
  const getServerOrigin = () => actualOrigin;

  const proxyService = createProxyService(config, {
    getDemoAllowedPrefixes: () => [`${getServerOrigin()}/demo-upstream/`],
  });

  const bangumiService = createBangumiService(config, store);
  const bangumiSyncService = createBangumiSyncService(config, store, logger);
  const sourceManager = createSourceManager(config, store, proxyService, getServerOrigin);
  const ruleImporter = createRuleImporter(config, sourceManager);
  const danmakuService = createDanmakuService(config, store);
  const externalPlayerService = createExternalPlayerService(store, config);
  const updaterService = createUpdaterService(config, store);
  const statsService = createStatsService(config, store, bangumiService, logger);
  const icloudSyncService = createICloudSyncService(config, store, sourceManager, logger);

  await sourceManager.reload();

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
      });
      return true;
    }

    // ---- Local Streaming & Image Proxy ----
    if (pathname === '/api/proxy/image' && method === 'GET') {
      await proxyService.handleImageProxy(req, res, urlObj);
      return true;
    }
    if (pathname === '/api/proxy/register' && method === 'POST') {
      const body = await readJsonBody(req);
      const session = proxyService.registerSession({
        url: body.url,
        headers: body.headers || {},
        type: body.type || 'auto',
      });
      sendJson(res, 200, {
        ...session,
        proxyUrl: `${getServerOrigin()}${session.proxyPath}`,
      });
      return true;
    }
    if (pathname === '/api/proxy/prewarm' && method === 'POST') {
      const body = await readJsonBody(req);
      let token = String(body.token || '').trim();
      if (!token && body.proxyPath) {
        const m = /\/api\/proxy\/stream\/([^/?#]+)/.exec(String(body.proxyPath));
        if (m) token = m[1];
      }
      const result = token ? proxyService.prewarmSession(token) : { ok: false, warming: false };
      sendJson(res, 200, result);
      return true;
    }

    // ---- Bangumi Metadata ----
    if (pathname === '/api/bangumi/calendar' && method === 'GET') {
      const refresh = searchParams.get('refresh') === '1';
      const data = await bangumiService.getCalendar(refresh);
      sendJson(res, 200, data);
      return true;
    }
    if (pathname === '/api/bangumi/search' && method === 'GET') {
      const q = searchParams.get('q') || '';
      const sort = searchParams.get('sort') || 'match';
      const limit = Math.min(50, Math.max(1, Number(searchParams.get('limit') || 24)));
      const offset = Math.max(0, Number(searchParams.get('offset') || 0));
      const data = await bangumiService.searchSubjects(q, { sort, limit, offset });
      sendJson(res, 200, data);
      return true;
    }
    if (pathname === '/api/bangumi/discover' && method === 'GET') {
      const preset = searchParams.get('preset') || 'season';
      const sort = searchParams.get('sort') || '';
      const year = searchParams.get('year') || '';
      const season = searchParams.get('season') || '';
      const tag = searchParams.get('tag') || '';
      const limit = Math.min(50, Math.max(1, Number(searchParams.get('limit') || 24)));
      const offset = Math.max(0, Number(searchParams.get('offset') || 0));
      const data = await bangumiService.discoverSubjects({ preset, sort, year, season, tag, limit, offset });
      sendJson(res, 200, data);
      return true;
    }
    if (pathname === '/api/bangumi/test' && method === 'POST') {
      const data = await bangumiService.testConnection();
      sendJson(res, 200, data);
      return true;
    }
    if (pathname === '/api/bangumi/me' && method === 'GET') {
      const refresh = searchParams.get('refresh') === '1';
      const data = await bangumiSyncService.getAuthStatus({ forceRefresh: refresh });
      sendJson(res, 200, data);
      return true;
    }
    if (pathname === '/api/bangumi/sync' && method === 'POST') {
      const body = await readJsonBody(req);
      const data = await bangumiSyncService.syncCollections({ direction: body.direction || 'both' });
      sendJson(res, 200, data);
      return true;
    }
    if (pathname === '/api/bangumi/sync/episode' && method === 'POST') {
      const body = await readJsonBody(req);
      if (!body.animeId || !body.episodeNumber) {
        sendError(res, 400, '缺少 animeId 或 episodeNumber');
        return true;
      }
      const data = await bangumiSyncService.pushEpisodeWatched(body.animeId, body.episodeNumber);
      sendJson(res, 200, data);
      return true;
    }
    const bgmSubjectMatch = /^\/api\/bangumi\/subject\/([^/]+)$/.exec(pathname);
    if (bgmSubjectMatch && method === 'GET') {
      const data = await bangumiService.getSubjectDetail(decodeURIComponent(bgmSubjectMatch[1]));
      sendJson(res, 200, data);
      return true;
    }

    // ---- Plugin Sources ----
    if (pathname === '/api/sources' && method === 'GET') {
      sendJson(res, 200, {
        sources: sourceManager.listSources(),
        builtinDir: config.builtinSourcesDir,
        userDir: config.userSourcesDir,
      });
      return true;
    }
    if (pathname === '/api/sources/reload' && method === 'POST') {
      const result = await sourceManager.reload();
      sendJson(res, 200, {
        ...result,
        sources: sourceManager.listSources(),
      });
      return true;
    }
    if (pathname === '/api/sources/health' && method === 'POST') {
      const results = await sourceManager.checkAllHealth();
      sendJson(res, 200, { results, sources: sourceManager.listSources() });
      return true;
    }
    if (pathname === '/api/sources/search' && method === 'GET') {
      const q = searchParams.get('q') || '';
      const idsParam = searchParams.get('ids');
      const sourceIds = idsParam ? idsParam.split(',').filter(Boolean) : null;
      const data = await sourceManager.searchAcrossSources(q, { sourceIds });
      sendJson(res, 200, data);
      return true;
    }
    if (pathname === '/api/sources/custom' && method === 'POST') {
      const body = await readJsonBody(req);
      const data = await sourceManager.saveCustomSource({
        fileName: body.fileName,
        content: body.content,
      });
      sendJson(res, 200, { ...data, sources: sourceManager.listSources() });
      return true;
    }
    if (pathname === '/api/sources/import/preview' && method === 'POST') {
      const body = await readJsonBody(req, 6 * 1024 * 1024);
      const data = await ruleImporter.parseAndPreview({
        rawText: body.rawText || '',
        subscriptionUrl: body.subscriptionUrl || '',
      });
      sendJson(res, 200, data);
      return true;
    }
    if (pathname === '/api/sources/import/commit' && method === 'POST') {
      const body = await readJsonBody(req, 6 * 1024 * 1024);
      const data = await ruleImporter.commitImport(body.items || [], {
        disableBuiltinDemo: body.disableBuiltinDemo !== false,
      });
      sendJson(res, 200, data);
      return true;
    }
    if (pathname === '/api/sources/open-dir' && method === 'POST') {
      const body = await readJsonBody(req);
      const target = body.scope === 'builtin' ? config.builtinSourcesDir : config.userSourcesDir;
      sendJson(res, 200, externalPlayerService.revealDirectory(target));
      return true;
    }
    if (pathname === '/api/sources/smart-match' && method === 'POST') {
      const body = await readJsonBody(req);
      const data = await sourceManager.smartMatchAcrossSources({
        animeId: body.animeId || '',
        titleCn: body.titleCn || '',
        title: body.title || '',
        aliases: Array.isArray(body.aliases) ? body.aliases : [],
        airDate: body.airDate || '',
        keyword: body.keyword || '',
        sourceIds: Array.isArray(body.sourceIds) ? body.sourceIds : null,
        autoFallback: body.autoFallback !== false,
      });
      sendJson(res, 200, data);
      return true;
    }
    if (pathname === '/api/sources/reorder' && method === 'POST') {
      const body = await readJsonBody(req);
      if (!Array.isArray(body.orderedIds)) {
        sendError(res, 400, '缺少 orderedIds 数组');
        return true;
      }
      const sources = sourceManager.reorderSources(body.orderedIds);
      sendJson(res, 200, { ok: true, sources });
      return true;
    }
    if (pathname === '/api/sources/binding' && method === 'POST') {
      const body = await readJsonBody(req);
      if (!body.animeId || !body.sourceId || !body.candidateId) {
        sendError(res, 400, '缺少 animeId、sourceId 或 candidateId');
        return true;
      }
      const binding = store.upsertAnimeSourceBinding({
        anime_id: body.animeId,
        source_id: body.sourceId,
        source_name: body.sourceName || '',
        candidate_id: body.candidateId,
        candidate_title: body.candidateTitle || '',
        route_name: body.routeName || '',
        custom_keyword: body.customKeyword || '',
      });
      sendJson(res, 200, { ok: true, binding });
      return true;
    }
    const srcBindingMatch = /^\/api\/sources\/binding\/([^/]+)$/.exec(pathname);
    if (srcBindingMatch) {
      const targetAnimeId = decodeURIComponent(srcBindingMatch[1]);
      if (method === 'GET') {
        sendJson(res, 200, { binding: store.getAnimeSourceBinding(targetAnimeId) });
        return true;
      }
      if (method === 'DELETE') {
        const deleted = store.deleteAnimeSourceBinding(targetAnimeId);
        sendJson(res, 200, { ok: true, deleted });
        return true;
      }
    }

    const srcActionMatch = /^\/api\/sources\/([^/]+)(?:\/([^/]+))?$/.exec(pathname);
    if (srcActionMatch) {
      const sourceId = decodeURIComponent(srcActionMatch[1]);
      const action = srcActionMatch[2] || '';

      if (!action && method === 'PATCH') {
        const body = await readJsonBody(req);
        if (body.enabled !== undefined) sourceManager.setSourceEnabled(sourceId, body.enabled);
        if (body.priority !== undefined) sourceManager.setSourcePriority(sourceId, body.priority);
        sendJson(res, 200, { ok: true, sources: sourceManager.listSources() });
        return true;
      }
      if (!action && method === 'DELETE') {
        const data = await sourceManager.deleteCustomSource(sourceId);
        sendJson(res, 200, { ...data, sources: sourceManager.listSources() });
        return true;
      }
      if (action === 'health' && method === 'POST') {
        const data = await sourceManager.checkHealth(sourceId);
        sendJson(res, 200, data);
        return true;
      }
      if (action === 'code' && method === 'GET') {
        const data = sourceManager.readSourceFile(sourceId);
        sendJson(res, 200, data);
        return true;
      }
      if (action === 'search' && method === 'GET') {
        const q = searchParams.get('q') || '';
        const data = await sourceManager.searchSingleSource(sourceId, q);
        sendJson(res, 200, data);
        return true;
      }
      if (action === 'detail' && method === 'GET') {
        const itemId = searchParams.get('id') || '';
        const data = await sourceManager.getSourceDetail(sourceId, itemId);
        sendJson(res, 200, data);
        return true;
      }
      if (action === 'resolve' && method === 'POST') {
        const body = await readJsonBody(req);
        const data = await sourceManager.resolveStream(sourceId, body.episodeUrl);
        sendJson(res, 200, data);
        return true;
      }
    }

    // ---- Danmaku (Bilibili Zero-Config Public XML + Dandanplay Open API v2 + Local XML) ----
    if (pathname === '/api/danmaku/match' && method === 'GET') {
      const data = await danmakuService.matchAndLoad({
        animeId: searchParams.get('animeId') || '',
        title: searchParams.get('title') || '',
        titleCn: searchParams.get('titleCn') || '',
        episodeNumber: Number(searchParams.get('episode') || 1),
        includeDemoFallback: searchParams.get('demo') === '1',
      });
      sendJson(res, 200, data);
      return true;
    }
    if (pathname === '/api/danmaku/search' && method === 'GET') {
      const q = searchParams.get('q') || searchParams.get('keyword') || '';
      const ep = searchParams.get('episode') || '';
      const data = await danmakuService.searchEpisodes(q, ep);
      sendJson(res, 200, data);
      return true;
    }
    const dmkAnimeMatch = /^\/api\/danmaku\/anime\/([^/]+)$/.exec(pathname);
    if (dmkAnimeMatch && method === 'GET') {
      const id = decodeURIComponent(dmkAnimeMatch[1]);
      const provider = searchParams.get('provider') || 'dandanplay';
      const data = await danmakuService.getAnimeEpisodes(id, provider);
      sendJson(res, 200, data);
      return true;
    }
    const dmkCommentMatch = /^\/api\/danmaku\/comments\/([^/]+)$/.exec(pathname);
    if (dmkCommentMatch && method === 'GET') {
      const id = decodeURIComponent(dmkCommentMatch[1]);
      const provider = searchParams.get('provider') || 'dandanplay';
      const data =
        provider === 'bilibili'
          ? await danmakuService.getBilibiliCommentsByCid(id)
          : provider === 'animeko'
            ? await danmakuService.getAnimekoCommentsByEpId(id)
            : provider === 'tencent'
              ? await danmakuService.getTencentCommentsByVid(id)
              : provider === 'iqiyi'
                ? await danmakuService.getIqiyiCommentsByVid(id)
                : provider === 'gamer'
                  ? await danmakuService.getBahamutCommentsBySn(id)
                  : await danmakuService.getComments(id);
      sendJson(res, 200, data);
      return true;
    }
    if (pathname === '/api/danmaku/from-bilibili' && method === 'POST') {
      const body = await readJsonBody(req);
      const data = await danmakuService.loadFromBilibiliLink(body.input, Number(body.episodeNumber || 1));
      sendJson(res, 200, data);
      return true;
    }
    if (pathname === '/api/danmaku/bind' && method === 'POST') {
      const body = await readJsonBody(req);
      const provider = body.provider || 'dandanplay';
      const rawStr = String(body.episodeKey ?? body.dandanEpisodeId ?? body.cid ?? '').trim();
      const isNumeric = /^-?\d+$/.test(rawStr);
      const numericVal = isNumeric ? Number(rawStr) : 0;
      const encodedId = isNumeric ? (provider === 'bilibili' ? -Math.abs(numericVal) : Math.abs(numericVal)) : 0;
      const episodeKey = isNumeric ? String(Math.abs(numericVal)) : rawStr;
      const saved = store.upsertDanmakuBinding({
        anime_id: body.animeId,
        episode_number: body.episodeNumber,
        dandan_episode_id: encodedId,
        episode_key: episodeKey,
        provider,
        anime_title: body.animeTitle || '',
        episode_title: body.episodeTitle || '',
        offset_sec: Number(body.offsetSec || 0),
      });
      // Optionally also persist series-level sticky binding so next episodes automatically follow!
      let seriesBinding = null;
      if (body.remoteAnimeId) {
        seriesBinding = store.upsertDanmakuSeriesBinding({
          anime_id: body.animeId,
          provider,
          remote_anime_id: String(body.remoteAnimeId),
          anime_title: body.animeTitle || '',
          episode_offset: Number(body.episodeOffset || 0),
        });
      }
      sendJson(res, 200, { ok: true, binding: saved, seriesBinding });
      return true;
    }
    if (pathname === '/api/danmaku/bind-series' && method === 'POST') {
      const body = await readJsonBody(req);
      if (!body.animeId || !body.remoteAnimeId) {
        sendError(res, 400, '缺少 animeId 或 remoteAnimeId');
        return true;
      }
      const saved = store.upsertDanmakuSeriesBinding({
        anime_id: body.animeId,
        provider: body.provider || 'dandanplay',
        remote_anime_id: String(body.remoteAnimeId),
        anime_title: body.animeTitle || '',
        episode_offset: Number(body.episodeOffset || 0),
      });
      sendJson(res, 200, { ok: true, seriesBinding: saved });
      return true;
    }
    const dmkSeriesDelMatch = /^\/api\/danmaku\/bind-series\/([^/]+)$/.exec(pathname);
    if (dmkSeriesDelMatch && method === 'DELETE') {
      const targetAnimeId = decodeURIComponent(dmkSeriesDelMatch[1]);
      store.deleteDanmakuSeriesBinding(targetAnimeId);
      store.deleteDanmakuBindingsForAnime(targetAnimeId);
      sendJson(res, 200, { ok: true });
      return true;
    }
    if (pathname === '/api/danmaku/parse-xml' && method === 'POST') {
      const xml = await readTextBody(req);
      const comments = danmakuService.parseBilibiliXml(xml, 'local-xml');
      sendJson(res, 200, { count: comments.length, comments, source: 'local-xml' });
      return true;
    }
    if (pathname === '/api/danmaku/test' && method === 'POST') {
      const data = await danmakuService.testConnection();
      sendJson(res, 200, data);
      return true;
    }

    // ---- External Players (IINA / mpv) ----
    if (pathname === '/api/external-players' && method === 'GET') {
      sendJson(res, 200, externalPlayerService.detectPlayers());
      return true;
    }
    if (pathname === '/api/external-players/launch' && method === 'POST') {
      const body = await readJsonBody(req, 5 * 1024 * 1024);
      const data = externalPlayerService.launch({
        player: body.player,
        proxyUrl: body.proxyUrl,
        rawUrl: body.rawUrl,
        headers: body.headers || {},
        title: body.title || 'Animer',
        startSec: Number(body.startSec || 0),
        mode: body.mode || null,
        superResMode: body.superResMode !== undefined ? body.superResMode : null,
        audioConfig: body.audioConfig !== undefined ? body.audioConfig : null,
        subtitle: body.subtitle || null,
      });
      sendJson(res, data.ok ? 200 : 200, data);
      return true;
    }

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
      icloudSyncService.scheduleAutoBackup('settings-updated');
      sendJson(res, 200, { settings: updated });
      return true;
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

      // 3. Static frontend files & SPA fallback (index.html gets per-session token & CSP)
      const relPath = pathname === '/' ? '/index.html' : pathname;
      const safeRel = path.normalize(relPath).replace(/^(\.\.[/\\])+/, '');
      const fullPath = path.join(config.publicDir, safeRel);
      if (fullPath === indexHtmlPath && serveHtmlWithToken(req, res, indexHtmlPath, config.apiToken)) {
        return;
      }
      if (fullPath.startsWith(config.publicDir) && serveStaticFile(req, res, fullPath)) {
        return;
      }

      // SPA fallback (only for extensionless app routes — never serve HTML/token for missing .js/.css/assets)
      if (!path.extname(pathname) && serveHtmlWithToken(req, res, indexHtmlPath, config.apiToken)) {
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
      port: server.address().port,
      host: config.host,
    };
  }

  async function stop() {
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
    app.logger.error('process', `Unhandled rejection: ${reason?.stack || reason?.message || reason}`);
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
