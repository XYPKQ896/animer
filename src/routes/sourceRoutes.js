import { readJsonBody, sendError, sendJson } from '../utils/http.js';

/**
 * Creates REST handlers for anime source plugins, smart-matching, health patrol, and community imports.
 *
 * @param {{ config: import('../types/animer.d.ts').AnimerConfig, store: import('../types/animer.d.ts').AnimerStore, sourceManager: any, sourcePatrolService: any, ruleImporter: any, externalPlayerService: import('../types/animer.d.ts').ExternalPlayerService }} deps
 * @returns {import('../types/animer.d.ts').RouteHandler}
 */
export function createSourceRoutes({
  config,
  store,
  sourceManager,
  sourcePatrolService,
  ruleImporter,
  externalPlayerService,
}) {
  return async function handleSourceRoutes(req, res, urlObj) {
    const { pathname, searchParams } = urlObj;
    const method = req.method || 'GET';

    if (!pathname.startsWith('/api/sources')) return false;

    if (pathname === '/api/sources' && method === 'GET') {
      sendJson(res, 200, {
        sources: sourceManager.listSources(),
        blockedScripts: sourceManager.listBlockedScripts(),
        allowScriptPlugins: sourceManager.isScriptPluginsAllowed(),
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
    if (pathname === '/api/sources/patrol/status' && method === 'GET') {
      sendJson(res, 200, sourcePatrolService.getStatus());
      return true;
    }
    if (pathname === '/api/sources/patrol' && method === 'POST') {
      const body = await readJsonBody(req);
      const data = await sourcePatrolService.runPatrol({
        autoDisable: body.autoDisable !== undefined ? Boolean(body.autoDisable) : null,
        includeBuiltinDemo: Boolean(body.includeBuiltinDemo),
      });
      sendJson(res, 200, data);
      return true;
    }
    if (pathname === '/api/sources/disable-failing' && method === 'POST') {
      const body = await readJsonBody(req);
      const data = sourcePatrolService.disableFailingSources({
        minFailures: body.minFailures !== undefined ? Number(body.minFailures) : 1,
      });
      sendJson(res, 200, data);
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
        confirmScriptRisk: Boolean(body.confirmScriptRisk),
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
      if (action === 'report-failure' && method === 'POST') {
        const body = await readJsonBody(req);
        const data = sourceManager.reportSourceFailure(sourceId, body.reason || '播放失败');
        sendJson(res, 200, { ok: Boolean(data), data });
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

    return false;
  };
}
