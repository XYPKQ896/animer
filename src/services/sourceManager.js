import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { sanitizeHeaderMap } from '../utils/http.js';
import { assertSafeUpstreamUrl, fetchSafeUpstream } from '../utils/ssrf.js';
import {
  buildSearchKeywords,
  extractEpisodeNumber,
  extractSeasonNumber,
  scoreCandidateMatch,
  titleSimilarity,
} from '../utils/text.js';
import {
  buildHtmlRuleAdapter,
  buildKazumiAdapter,
  buildMacCmsAdapter,
  buildStaticAdapter,
  detectStreamType,
  looksLikeRawKazumiRule,
} from './sources/ruleAdapters.js';

export function createSourceManager(config, store, proxyService, getServerOrigin) {
  const loaded = new Map();
  let blockedScripts = [];
  const searchCache = new Map(); // key -> { data, expiresAt }
  const detailCache = new Map(); // key -> { data, expiresAt }
  const streamCache = new Map(); // key -> { data, expiresAt }
  const inflightSearch = new Map();
  const inflightDetail = new Map();
  const inflightResolve = new Map();
  const SEARCH_CACHE_TTL_MS = 3 * 60 * 1000;
  const DETAIL_CACHE_TTL_MS = 5 * 60 * 1000;
  const STREAM_CACHE_TTL_MS = 5 * 60 * 1000;
  const MAX_CACHE_ENTRIES = 80;
  const MAX_STREAM_CACHE = 40;

  const getSsrfOpts = () => ({
    allowPrivate: Boolean(config?.allowPrivateUpstream),
    allowedLocalPrefixes: [`${getServerOrigin()}/demo-upstream/`],
  });

  const isScriptPluginsAllowed = () => Boolean(store.getSettings().allowScriptPlugins);

  function setBoundedCache(map, key, data, ttlMs, maxEntries = MAX_CACHE_ENTRIES) {
    if (map.has(key)) map.delete(key);
    map.set(key, { data, expiresAt: Date.now() + ttlMs });
    while (map.size > maxEntries) {
      map.delete(map.keys().next().value);
    }
  }

  function getBoundedCache(map, key) {
    const entry = map.get(key);
    if (!entry) return null;
    if (entry.expiresAt < Date.now()) {
      map.delete(key);
      return null;
    }
    return entry.data;
  }

  function clearRuntimeCache() {
    searchCache.clear();
    detailCache.clear();
    streamCache.clear();
  }

  function buildContext(manifest) {
    return {
      serverOrigin: getServerOrigin(),
      baseUrl: manifest?.baseUrl || '',
      headers: manifest?.headers || {},
      extractEpisodeNumber,
      fetch: (url, opts = {}, timeoutMs = 10000) =>
        fetchSafeUpstream(
          url,
          {
            ...opts,
            headers: {
              ...(manifest?.headers || {}),
              ...(opts.headers || {}),
            },
          },
          timeoutMs,
          getSsrfOpts()
        ),
    };
  }

  async function loadSingleFile(filePath, scope) {
    const ext = path.extname(filePath).toLowerCase();
    const baseName = path.basename(filePath);
    if (baseName.startsWith('_') || baseName.endsWith('.example')) return null;

    if (baseName.endsWith('.source.json') || (scope === 'user' && ext === '.json')) {
      const raw = fs.readFileSync(filePath, 'utf8');
      const rule = JSON.parse(raw);

      // Allow dropping raw Kazumi .json files directly into userSourcesDir!
      if (!rule.type && looksLikeRawKazumiRule(rule)) {
        const slug = path.basename(baseName, '.json').toLowerCase().replace(/[^a-z0-9_-]+/g, '-');
        const adapter = buildKazumiAdapter({
          id: `kazumi-${slug}`,
          name: rule.name,
          version: rule.version || '1.0',
          type: 'kazumi',
          kazumi: rule,
        });
        return { ...adapter, filePath, fileName: baseName, scope, format: 'json' };
      }

      if (!rule.id || !rule.name || !rule.type) {
        throw new Error(`Rule ${baseName} missing required fields (id, name, type)`);
      }

      let adapter;
      if (rule.type === 'maccms') adapter = buildMacCmsAdapter(rule);
      else if (rule.type === 'kazumi') adapter = buildKazumiAdapter(rule);
      else if (rule.type === 'html-rule') adapter = buildHtmlRuleAdapter(rule);
      else if (rule.type === 'static') adapter = buildStaticAdapter(rule);
      else throw new Error(`Unsupported JSON source type "${rule.type}" in ${baseName}`);

      return {
        ...adapter,
        filePath,
        fileName: baseName,
        scope,
        format: 'json',
      };
    }

    if (baseName.endsWith('.source.mjs') || (ext === '.mjs' && baseName.includes('.source'))) {
      if (scope !== 'builtin' && !isScriptPluginsAllowed()) {
        return {
          _blockedScript: true,
          fileName: baseName,
          filePath,
          reason: '安全策略已禁用第三方 JS 脚本源（需在设置中开启「允许执行自定义 JS 脚本动漫源」）',
        };
      }
      const stat = fs.statSync(filePath);
      const importUrl = `${pathToFileURL(filePath).href}?v=${stat.mtimeMs}`;
      const mod = await import(importUrl);
      if (!mod.manifest?.id || !mod.manifest?.name || typeof mod.search !== 'function') {
        throw new Error(`Script plugin ${baseName} must export manifest {id, name} and search()`);
      }
      return {
        manifest: {
          version: '1.0.0',
          type: 'script',
          priority: 50,
          enabled: true,
          headers: {},
          ...mod.manifest,
        },
        search: mod.search,
        getDetail: mod.getDetail,
        resolveStream: mod.resolveStream,
        healthCheck: mod.healthCheck,
        filePath,
        fileName: baseName,
        scope,
        format: 'mjs',
      };
    }

    return null;
  }

  async function reload() {
    loaded.clear();
    blockedScripts = [];
    clearRuntimeCache();
    const errors = [];
    const scanDirs = [
      { dir: config.builtinSourcesDir, scope: 'builtin' },
      { dir: config.userSourcesDir, scope: 'user' },
    ];

    for (const { dir, scope } of scanDirs) {
      if (!dir || !fs.existsSync(dir)) continue;
      const entries = fs.readdirSync(dir).sort();
      for (const name of entries) {
        const fullPath = path.join(dir, name);
        if (!fs.statSync(fullPath).isFile()) continue;
        try {
          const plugin = await loadSingleFile(fullPath, scope);
          if (plugin?._blockedScript) {
            blockedScripts.push({ fileName: plugin.fileName, reason: plugin.reason });
          } else if (plugin) {
            loaded.set(plugin.manifest.id, plugin);
          }
        } catch (err) {
          errors.push({ file: name, error: err.message });
        }
      }
    }

    return {
      count: loaded.size,
      errors,
      blockedScripts: [...blockedScripts],
      allowScriptPlugins: isScriptPluginsAllowed(),
    };
  }

  function listBlockedScripts() {
    return [...blockedScripts];
  }

  function listSources() {
    const states = store.listSourceStates();
    const list = [];
    for (const plugin of loaded.values()) {
      const st = states[plugin.manifest.id];
      list.push({
        id: plugin.manifest.id,
        name: plugin.manifest.name,
        version: plugin.manifest.version,
        type: plugin.manifest.type,
        format: plugin.format,
        scope: plugin.scope,
        fileName: plugin.fileName,
        baseUrl: plugin.manifest.baseUrl || '',
        description: plugin.manifest.description || '',
        builtinDemo: Boolean(plugin.manifest.builtinDemo),
        enabled: st ? st.enabled : plugin.manifest.enabled !== false,
        priority: st ? st.priority : Number(plugin.manifest.priority ?? 50),
        healthStatus: st?.health_status || 'unknown',
        latencyMs: st?.latency_ms ?? null,
        lastCheckedAt: st?.last_checked_at ?? null,
        lastError: st?.last_error || '',
        consecutiveFailures: Math.max(0, Number(st?.consecutive_failures || 0)),
      });
    }
    return list.sort((a, b) => a.priority - b.priority || a.name.localeCompare(b.name));
  }

  function getPlugin(sourceId) {
    return loaded.get(sourceId) || null;
  }

  async function searchSingleSource(sourceId, keyword) {
    const plugin = getPlugin(sourceId);
    if (!plugin) throw new Error(`未找到动漫源: ${sourceId}`);
    const cacheKey = `${sourceId}::${String(keyword || '').trim().toLowerCase()}`;
    const cached = getBoundedCache(searchCache, cacheKey);
    if (cached) return cached;
    if (inflightSearch.has(cacheKey)) return inflightSearch.get(cacheKey);

    const run = (async () => {
      const ctx = buildContext(plugin.manifest);
      const start = Date.now();
      const rawItems = await plugin.search(keyword, ctx);
      const latencyMs = Date.now() - start;
      const items = (Array.isArray(rawItems) ? rawItems : []).map((it) => ({
        ...it,
        sourceId: plugin.manifest.id,
        sourceName: plugin.manifest.name,
        score: titleSimilarity(keyword, it.title || ''),
      }));
      items.sort((a, b) => b.score - a.score);
      const result = {
        sourceId: plugin.manifest.id,
        sourceName: plugin.manifest.name,
        latencyMs,
        items,
      };
      setBoundedCache(searchCache, cacheKey, result, SEARCH_CACHE_TTL_MS);
      return result;
    })().finally(() => {
      inflightSearch.delete(cacheKey);
    });

    inflightSearch.set(cacheKey, run);
    return run;
  }

  async function searchAcrossSources(keyword, { sourceIds = null } = {}) {
    const all = listSources().filter((s) => s.enabled);
    const targets = Array.isArray(sourceIds) && sourceIds.length > 0
      ? all.filter((s) => sourceIds.includes(s.id))
      : all;

    const settled = await Promise.all(
      targets.map(async (src) => {
        try {
          const res = await searchSingleSource(src.id, keyword);
          return {
            sourceId: src.id,
            sourceName: src.name,
            type: src.type,
            builtinDemo: src.builtinDemo,
            ok: true,
            latencyMs: res.latencyMs,
            items: res.items,
          };
        } catch (err) {
          return {
            sourceId: src.id,
            sourceName: src.name,
            type: src.type,
            builtinDemo: src.builtinDemo,
            ok: false,
            error: err.message,
            items: [],
          };
        }
      })
    );

    return {
      keyword,
      results: settled,
    };
  }

  async function smartMatchAcrossSources({
    animeId = '',
    titleCn = '',
    title = '',
    aliases = [],
    airDate = '',
    keyword = '',
    sourceIds = null,
    autoFallback = true,
  } = {}) {
    const cleanAnimeId = String(animeId || '').trim();
    const binding = cleanAnimeId && typeof store.getAnimeSourceBinding === 'function'
      ? store.getAnimeSourceBinding(cleanAnimeId)
      : null;

    const keywords = buildSearchKeywords({
      titleCn,
      title,
      aliases: Array.isArray(aliases) ? aliases : [],
      customKeyword: keyword,
    });

    const allEnabled = listSources().filter((s) => s.enabled);
    const targets = Array.isArray(sourceIds) && sourceIds.length > 0
      ? allEnabled.filter((s) => sourceIds.includes(s.id))
      : allEnabled;

    if (keywords.length === 0 || targets.length === 0) {
      return {
        animeId: cleanAnimeId,
        keyword: keywords[0] || String(keyword || titleCn || title || '').trim(),
        keywords,
        binding,
        recommended: null,
        results: [],
      };
    }

    const targetTitles = [
      keyword,
      titleCn,
      title,
      ...(Array.isArray(aliases) ? aliases : []),
    ]
      .map((s) => String(s || '').trim())
      .filter(Boolean);
    const targetSeason = extractSeasonNumber(keyword || titleCn || title);
    const targetYear = /\b((?:19|20)\d{2})\b/.exec(String(airDate || ''))?.[1] || '';

    const hasRealSources = targets.some((s) => !s.builtinDemo);

    const evaluated = await Promise.all(
      targets.map(async (src, priorityRank) => {
        const attemptedKeywords = [keywords[0]];
        let totalLatencyMs = 0;

        // Stage 1: Primary keyword search
        let stage1;
        try {
          stage1 = await searchSingleSource(src.id, keywords[0]);
          totalLatencyMs += Number(stage1.latencyMs || 0);
        } catch (err) {
          return {
            sourceId: src.id,
            sourceName: src.name,
            type: src.type,
            builtinDemo: src.builtinDemo,
            priority: src.priority,
            priorityRank,
            healthStatus: src.healthStatus,
            healthLatencyMs: src.latencyMs,
            ok: false,
            error: err.message,
            latencyMs: totalLatencyMs,
            bestScore: 0,
            compositeScore: -999,
            matchedKeyword: keywords[0],
            attemptedKeywords,
            items: [],
          };
        }

        const mergedById = new Map();
        const ingestItems = (rawList, usedKw) => {
          for (const it of rawList || []) {
            const idKey = String(it.id ?? it.title ?? Math.random());
            const score = scoreCandidateMatch(it.title || '', {
              targetTitles,
              targetSeason,
              targetYear,
              candidateYear: it.year || '',
            });
            const confidence = score >= 0.72 ? 'high' : score >= 0.45 ? 'medium' : 'low';
            const prev = mergedById.get(idKey);
            if (!prev || score > prev.score) {
              mergedById.set(idKey, {
                ...it,
                score,
                confidence,
                matchedKeyword: usedKw,
              });
            }
          }
        };

        ingestItems(stage1.items, keywords[0]);
        let bestScore = 0;
        for (const it of mergedById.values()) {
          if (it.score > bestScore) bestScore = it.score;
        }

        // Stage 2: Adaptive fallback keywords only when Stage 1 succeeded without a solid match
        if (autoFallback !== false && bestScore < 0.62 && keywords.length > 1) {
          const fallbackKeywords = keywords.slice(1, 3);
          for (const fbKw of fallbackKeywords) {
            attemptedKeywords.push(fbKw);
            try {
              const res = await searchSingleSource(src.id, fbKw);
              totalLatencyMs += Number(res.latencyMs || 0);
              ingestItems(res.items, fbKw);
              for (const it of mergedById.values()) {
                if (it.score > bestScore) bestScore = it.score;
              }
              if (bestScore >= 0.72) break;
            } catch {
              // ignore individual fallback error if Stage 1 succeeded
            }
          }
        }

        const items = Array.from(mergedById.values()).sort((a, b) => b.score - a.score);
        bestScore = items[0]?.score || 0;
        const topMatchedKeyword = items[0]?.matchedKeyword || keywords[0];

        let compositeScore = -100;
        if (items.length > 0) {
          compositeScore = bestScore * 100;
          compositeScore += Math.max(0, 12 - priorityRank * 2);
          if (src.healthStatus === 'ok') compositeScore += 4;
          else if (src.healthStatus === 'error') compositeScore -= 8;
          if (totalLatencyMs > 0 && totalLatencyMs < 1200) compositeScore += 2;
          if (src.builtinDemo && hasRealSources) compositeScore -= 18;
          if (binding && binding.source_id === src.id) compositeScore += 45;
        }

        return {
          sourceId: src.id,
          sourceName: src.name,
          type: src.type,
          builtinDemo: src.builtinDemo,
          priority: src.priority,
          priorityRank,
          healthStatus: src.healthStatus,
          healthLatencyMs: src.latencyMs,
          ok: true,
          latencyMs: totalLatencyMs,
          bestScore,
          compositeScore: Number(compositeScore.toFixed(2)),
          matchedKeyword: topMatchedKeyword,
          attemptedKeywords,
          items,
        };
      })
    );

    const tierOf = (r) => {
      if (!r.ok) return 3;
      if (r.items.length === 0) return 2;
      if (binding && binding.source_id === r.sourceId) return 0;
      if (r.bestScore >= 0.42) return 0;
      return 1;
    };

    evaluated.sort((a, b) => {
      const ta = tierOf(a);
      const tb = tierOf(b);
      if (ta !== tb) return ta - tb;
      if (ta === 0) return b.compositeScore - a.compositeScore || a.priorityRank - b.priorityRank;
      if (ta === 1) return b.bestScore - a.bestScore || a.priorityRank - b.priorityRank;
      return a.priorityRank - b.priorityRank;
    });

    let recommended = null;
    const boundRes = binding
      ? evaluated.find((r) => r.sourceId === binding.source_id && r.ok && r.items.length > 0)
      : null;

    if (boundRes) {
      let candIdx = boundRes.items.findIndex((c) => String(c.id) === String(binding.candidate_id));
      if (candIdx < 0 && binding.candidate_title) {
        candIdx = boundRes.items.findIndex((c) => c.title === binding.candidate_title);
      }
      if (candIdx < 0) candIdx = 0;
      const cand = boundRes.items[candIdx];
      recommended = {
        sourceId: boundRes.sourceId,
        sourceName: boundRes.sourceName,
        candidateIndex: candIdx,
        candidateId: cand.id,
        candidateTitle: cand.title || '',
        routeName: binding.route_name || '',
        score: cand.score,
        confidence: cand.confidence,
        isBound: true,
        lowConfidence: cand.score < 0.45,
      };
    } else {
      const topRes = evaluated.find((r) => r.ok && r.items.length > 0);
      if (topRes) {
        const cand = topRes.items[0];
        recommended = {
          sourceId: topRes.sourceId,
          sourceName: topRes.sourceName,
          candidateIndex: 0,
          candidateId: cand.id,
          candidateTitle: cand.title || '',
          routeName: '',
          score: cand.score,
          confidence: cand.confidence,
          isBound: false,
          lowConfidence: cand.score < 0.45,
        };
      }
    }

    return {
      animeId: cleanAnimeId,
      keyword: keywords[0],
      keywords,
      binding,
      recommended,
      results: evaluated,
    };
  }

  async function getSourceDetail(sourceId, sourceAnimeId) {
    const plugin = getPlugin(sourceId);
    if (!plugin) throw new Error(`未找到动漫源: ${sourceId}`);
    const cacheKey = `${sourceId}::${String(sourceAnimeId)}`;
    const cached = getBoundedCache(detailCache, cacheKey);
    if (cached) return cached;
    if (inflightDetail.has(cacheKey)) return inflightDetail.get(cacheKey);

    const run = (async () => {
      const ctx = buildContext(plugin.manifest);
      const detail = await plugin.getDetail(sourceAnimeId, ctx);
      const routes = (detail.routes || []).map((route, rIdx) => ({
        name: route.name || `线路 ${rIdx + 1}`,
        episodes: (route.episodes || []).map((ep, eIdx) => ({
          number: Number(ep.number ?? extractEpisodeNumber(ep.title, eIdx + 1)),
          title: ep.title || `第 ${eIdx + 1} 话`,
          url: ep.url,
          headers: ep.headers || null,
          type: ep.type || detectStreamType(ep.url),
        })),
      }));
      const result = {
        sourceId: plugin.manifest.id,
        sourceName: plugin.manifest.name,
        id: String(detail.id || sourceAnimeId),
        title: detail.title || '',
        cover: detail.cover || '',
        routes,
      };
      setBoundedCache(detailCache, cacheKey, result, DETAIL_CACHE_TTL_MS);
      return result;
    })().finally(() => {
      inflightDetail.delete(cacheKey);
    });

    inflightDetail.set(cacheKey, run);
    return run;
  }

  async function resolveStream(sourceId, episodeUrl) {
    const plugin = getPlugin(sourceId);
    if (!plugin) throw new Error(`未找到动漫源: ${sourceId}`);
    const cacheKey = `${sourceId}::${String(episodeUrl || '').trim()}`;
    const cached = getBoundedCache(streamCache, cacheKey);
    if (cached && cached.token && proxyService.getSession(cached.token)) {
      return cached;
    }
    if (inflightResolve.has(cacheKey)) {
      return inflightResolve.get(cacheKey);
    }

    const run = (async () => {
      const ctx = buildContext(plugin.manifest);
      const resolved = plugin.resolveStream
        ? await plugin.resolveStream(episodeUrl, ctx)
        : { url: episodeUrl, type: detectStreamType(episodeUrl), headers: plugin.manifest.headers || {} };

      // Handle JS-rendered Kazumi play pages that require client-side WebView sniffing
      if (resolved?.needsWebviewSniff && resolved?.playPageUrl) {
        await assertSafeUpstreamUrl(resolved.playPageUrl, getSsrfOpts());
        return {
          sourceId: plugin.manifest.id,
          sourceName: plugin.manifest.name,
          needsWebviewSniff: true,
          playPageUrl: resolved.playPageUrl,
          headers: sanitizeHeaderMap({
            ...(plugin.manifest.headers || {}),
            ...(resolved.headers || {}),
          }),
          note: resolved.note || '该播放页需要 WebView 嗅探真实流地址',
        };
      }

      if (!resolved?.url) {
        throw new Error('源插件未返回有效的视频流地址');
      }

      const headers = sanitizeHeaderMap({
        ...(plugin.manifest.headers || {}),
        ...(resolved.headers || {}),
      });
      const streamType = resolved.type || detectStreamType(resolved.url);
      const session = proxyService.registerSession({
        url: resolved.url,
        headers,
        type: streamType,
      });

      const result = {
        sourceId: plugin.manifest.id,
        sourceName: plugin.manifest.name,
        token: session.token,
        rawUrl: resolved.url,
        proxyPath: session.proxyPath,
        proxyUrl: `${getServerOrigin()}${session.proxyPath}`,
        type: session.isHls ? 'hls' : streamType,
        headers,
        quality: resolved.quality || '',
        note: resolved.note || '',
      };
      setBoundedCache(streamCache, cacheKey, result, STREAM_CACHE_TTL_MS, MAX_STREAM_CACHE);
      return result;
    })().finally(() => {
      inflightResolve.delete(cacheKey);
    });

    inflightResolve.set(cacheKey, run);
    return run;
  }

  async function checkHealth(sourceId) {
    const plugin = getPlugin(sourceId);
    if (!plugin) throw new Error(`未找到动漫源: ${sourceId}`);
    const ctx = buildContext(plugin.manifest);
    const start = Date.now();
    try {
      let result;
      if (typeof plugin.healthCheck === 'function') {
        result = await plugin.healthCheck(ctx);
      } else {
        const res = await plugin.search('动画', ctx);
        result = {
          ok: Array.isArray(res),
          latencyMs: Date.now() - start,
          message: Array.isArray(res) ? `搜索接口可用 (${res.length} 条结果)` : '搜索返回异常',
        };
      }
      const latencyMs = result.latencyMs ?? Date.now() - start;
      const healthStatus = result.ok ? 'ok' : 'error';
      const prevState = store.getSourceState(sourceId);
      const consecutiveFailures = result.ok ? 0 : Math.max(0, Number(prevState?.consecutive_failures || 0)) + 1;
      store.upsertSourceState(sourceId, {
        health_status: healthStatus,
        latency_ms: latencyMs,
        last_checked_at: Date.now(),
        last_error: result.ok ? '' : result.message || '检测失败',
        consecutive_failures: consecutiveFailures,
      });
      return {
        sourceId,
        ok: Boolean(result.ok),
        healthStatus,
        latencyMs,
        consecutiveFailures,
        message: result.message || (result.ok ? '可用' : '不可用'),
      };
    } catch (err) {
      const latencyMs = Date.now() - start;
      const prevState = store.getSourceState(sourceId);
      const consecutiveFailures = Math.max(0, Number(prevState?.consecutive_failures || 0)) + 1;
      store.upsertSourceState(sourceId, {
        health_status: 'error',
        latency_ms: latencyMs,
        last_checked_at: Date.now(),
        last_error: err.message,
        consecutive_failures: consecutiveFailures,
      });
      return {
        sourceId,
        ok: false,
        healthStatus: 'error',
        latencyMs,
        consecutiveFailures,
        message: err.message,
      };
    }
  }

  function reportSourceFailure(sourceId, reason = '') {
    const plugin = getPlugin(sourceId);
    if (!plugin) return null;
    const prevState = store.getSourceState(sourceId);
    const consecutiveFailures = Math.max(0, Number(prevState?.consecutive_failures || 0)) + 1;
    const updated = store.upsertSourceState(sourceId, {
      health_status: 'error',
      last_checked_at: Date.now(),
      last_error: String(reason || '播放失败').slice(0, 240),
      consecutive_failures: consecutiveFailures,
    });
    return {
      sourceId,
      consecutiveFailures: Number(updated?.consecutive_failures || consecutiveFailures),
      healthStatus: updated?.health_status || 'error',
      lastError: updated?.last_error || '',
    };
  }

  async function checkAllHealth() {
    const sources = listSources();
    const checks = await Promise.all(sources.map((s) => checkHealth(s.id)));
    return checks;
  }

  function readSourceFile(sourceId) {
    const plugin = getPlugin(sourceId);
    if (!plugin) throw new Error(`未找到动漫源: ${sourceId}`);
    return {
      sourceId: plugin.manifest.id,
      fileName: plugin.fileName,
      scope: plugin.scope,
      format: plugin.format,
      filePath: plugin.filePath,
      content: fs.readFileSync(plugin.filePath, 'utf8'),
    };
  }

  async function saveCustomSource({ fileName, content, confirmScriptRisk = false }) {
    const safeName = path.basename(String(fileName || '').trim()).replace(/[^a-zA-Z0-9._-]/g, '-');
    if (!safeName || (!safeName.endsWith('.source.json') && !safeName.endsWith('.source.mjs'))) {
      throw new Error('文件名必须以 .source.json 或 .source.mjs 结尾');
    }
    if (safeName.startsWith('_')) {
      throw new Error('文件名不能以下划线开头');
    }
    if (safeName.endsWith('.source.mjs')) {
      if (!isScriptPluginsAllowed()) {
        /** @type {import('../types/animer.d.ts').HttpError} */
        const err = new Error(
          '安全策略当前禁止保存或执行自定义 JS 脚本源（.source.mjs）。请先在「设置 → 账号与云同步」开启「允许执行自定义 JS 脚本动漫源」。'
        );
        err.statusCode = 403;
        throw err;
      }
      if (!confirmScriptRisk) {
        /** @type {import('../types/animer.d.ts').HttpError} */
        const err = new Error('保存 .source.mjs 脚本源前须显式确认脚本风险（confirmScriptRisk: true）');
        err.statusCode = 400;
        throw err;
      }
    }
    const contentStr = String(content ?? '');
    if (Buffer.byteLength(contentStr, 'utf8') > 512 * 1024) {
      /** @type {import('../types/animer.d.ts').HttpError} */
      const err = new Error('规则文件内容不能超过 512 KB');
      err.statusCode = 413;
      throw err;
    }
    if (safeName.endsWith('.source.json')) {
      const parsed = JSON.parse(contentStr);
      if (!looksLikeRawKazumiRule(parsed) && (!parsed.id || !parsed.name || !parsed.type)) {
        throw new Error('JSON 规则必须包含 id、name 和 type 字段（或标准 Kazumi 规则结构）');
      }
    }
    const baseDir = path.resolve(config.userSourcesDir);
    const targetPath = path.resolve(baseDir, safeName);
    if (!targetPath.startsWith(`${baseDir}${path.sep}`)) {
      /** @type {import('../types/animer.d.ts').HttpError} */
      const err = new Error('非法文件路径');
      err.statusCode = 400;
      throw err;
    }
    fs.writeFileSync(targetPath, contentStr, 'utf8');
    const reloadResult = await reload();
    return { savedPath: targetPath, fileName: safeName, reloadResult };
  }

  async function deleteCustomSource(sourceId) {
    const plugin = getPlugin(sourceId);
    if (!plugin) throw new Error(`未找到动漫源: ${sourceId}`);
    if (plugin.scope === 'builtin') {
      throw new Error('内置源不可删除，可通过开关禁用');
    }
    if (fs.existsSync(plugin.filePath)) {
      fs.unlinkSync(plugin.filePath);
    }
    store.deleteSourceState(sourceId);
    await reload();
    return { deleted: true, sourceId };
  }

  function setSourceEnabled(sourceId, enabled) {
    clearRuntimeCache();
    return store.upsertSourceState(sourceId, { enabled: Boolean(enabled) });
  }

  function setSourcePriority(sourceId, priority) {
    clearRuntimeCache();
    return store.upsertSourceState(sourceId, { priority: Number(priority) });
  }

  function reorderSources(orderedIds = []) {
    const cleanIds = (Array.isArray(orderedIds) ? orderedIds : [])
      .map((id) => String(id || '').trim())
      .filter((id) => id && loaded.has(id));
    const seen = new Set(cleanIds);
    const currentOrdered = listSources().map((s) => s.id);
    for (const id of currentOrdered) {
      if (!seen.has(id)) {
        seen.add(id);
        cleanIds.push(id);
      }
    }
    cleanIds.forEach((id, idx) => {
      store.upsertSourceState(id, { priority: (idx + 1) * 10 });
    });
    clearRuntimeCache();
    return listSources();
  }

  return {
    reload,
    listSources,
    listBlockedScripts,
    isScriptPluginsAllowed,
    getPlugin,
    searchSingleSource,
    searchAcrossSources,
    smartMatchAcrossSources,
    getSourceDetail,
    resolveStream,
    checkHealth,
    checkAllHealth,
    reportSourceFailure,
    readSourceFile,
    saveCustomSource,
    deleteCustomSource,
    setSourceEnabled,
    setSourcePriority,
    reorderSources,
    clearRuntimeCache,
  };
}
