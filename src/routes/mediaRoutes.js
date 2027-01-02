import { readJsonBody, readTextBody, sendError, sendJson } from '../utils/http.js';

/**
 * Creates REST handlers for proxy, Bangumi metadata/sync, danmaku, and external players.
 *
 * @param {{ store: import('../types/animer.d.ts').AnimerStore, proxyService: import('../types/animer.d.ts').ProxyService, bangumiService: any, bangumiSyncService: any, danmakuService: any, externalPlayerService: import('../types/animer.d.ts').ExternalPlayerService, getServerOrigin: () => string }} deps
 * @returns {import('../types/animer.d.ts').RouteHandler}
 */
export function createMediaRoutes({
  store,
  proxyService,
  bangumiService,
  bangumiSyncService,
  danmakuService,
  externalPlayerService,
  getServerOrigin,
}) {
  return async function handleMediaRoutes(req, res, urlObj) {
    const { pathname, searchParams } = urlObj;
    const method = req.method || 'GET';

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
    if (pathname === '/api/external-players/sessions' && method === 'GET') {
      sendJson(res, 200, { sessions: externalPlayerService.getActiveSessions() });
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
        tracking: body.tracking || null,
      });
      sendJson(res, 200, data);
      return true;
    }

    return false;
  };
}
