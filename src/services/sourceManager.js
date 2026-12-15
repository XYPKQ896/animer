import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { fetchWithTimeout, sanitizeHeaderMap } from '../utils/http.js';
import { extractEpisodeNumber, titleSimilarity } from '../utils/text.js';

function resolveTemplate(template, vars = {}) {
  return String(template || '').replace(/\{\{(\w+)\}\}/g, (_, key) => {
    const val = vars[key];
    return val === undefined || val === null ? '' : encodeURIComponent(String(val));
  });
}

function resolveTemplateRaw(template, vars = {}) {
  return String(template || '').replace(/\{\{(\w+)\}\}/g, (_, key) => {
    const val = vars[key];
    return val === undefined || val === null ? '' : String(val);
  });
}

function absUrl(maybeRelative, baseUrl) {
  if (!maybeRelative) return '';
  try {
    return new URL(maybeRelative, baseUrl).toString();
  } catch {
    return maybeRelative;
  }
}

function detectStreamType(url = '') {
  if (/\.m3u8(?:$|\?)/i.test(url)) return 'hls';
  if (/\.(?:mp4|m4v|webm|mov)(?:$|\?)/i.test(url)) return 'mp4';
  return 'auto';
}

/**
 * Adapter for standard MacCMS / AppleCMS JSON VOD APIs (?ac=detail&wd=...).
 */
function buildMacCmsAdapter(rule) {
  const apiUrl = rule.apiUrl;
  const baseHeaders = sanitizeHeaderMap(rule.headers || {});

  function parseVodPlayRoutes(item) {
    const froms = String(item.vod_play_from || '默认线路').split('$$$');
    const urls = String(item.vod_play_url || '').split('$$$');
    const preferM3u8 = rule.preferM3u8 !== false;
    const routes = [];

    for (let i = 0; i < urls.length; i++) {
      const routeName = (froms[i] || `线路 ${i + 1}`).trim();
      const rawBlock = (urls[i] || '').trim();
      if (!rawBlock) continue;

      const episodes = [];
      const entries = rawBlock.split('#').filter(Boolean);
      entries.forEach((entry, idx) => {
        const sepIdx = entry.indexOf('$');
        const label = sepIdx >= 0 ? entry.slice(0, sepIdx).trim() : `第 ${idx + 1} 集`;
        const epUrl = sepIdx >= 0 ? entry.slice(sepIdx + 1).trim() : entry.trim();
        if (!epUrl) return;
        episodes.push({
          number: extractEpisodeNumber(label, idx + 1),
          title: label || `第 ${idx + 1} 集`,
          url: epUrl,
        });
      });

      if (episodes.length > 0) {
        const isM3u8Route = episodes.some((e) => /\.m3u8/i.test(e.url));
        routes.push({
          name: routeName,
          isM3u8Route,
          episodes,
        });
      }
    }

    if (preferM3u8) {
      routes.sort((a, b) => Number(b.isM3u8Route) - Number(a.isM3u8Route));
    }

    return routes.map(({ name, episodes }) => ({ name, episodes }));
  }

  return {
    manifest: {
      id: rule.id,
      name: rule.name,
      version: rule.version || '1.0.0',
      type: 'maccms',
      baseUrl: rule.baseUrl || apiUrl,
      priority: Number(rule.priority ?? 50),
      enabled: rule.enabled !== false,
      description: rule.description || 'MacCMS JSON API 动漫源规则',
      headers: baseHeaders,
    },

    async search(keyword, ctx) {
      const url = new URL(apiUrl);
      url.searchParams.set('ac', 'detail');
      url.searchParams.set('wd', keyword);
      if (rule.typeFilter) url.searchParams.set('t', String(rule.typeFilter));
      const resp = await ctx.fetch(url.toString(), { headers: baseHeaders });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const data = await resp.json();
      const list = Array.isArray(data.list) ? data.list : [];
      return list.slice(0, 20).map((item) => ({
        id: String(item.vod_id),
        title: item.vod_name || '',
        cover: item.vod_pic || '',
        remarks: item.vod_remarks || '',
        year: item.vod_year || '',
        routes: parseVodPlayRoutes(item),
      }));
    },

    async getDetail(sourceAnimeId, ctx) {
      const url = new URL(apiUrl);
      url.searchParams.set('ac', 'detail');
      url.searchParams.set('ids', String(sourceAnimeId));
      const resp = await ctx.fetch(url.toString(), { headers: baseHeaders });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const data = await resp.json();
      const item = Array.isArray(data.list) ? data.list[0] : null;
      if (!item) throw new Error('未找到对应条目');
      return {
        id: String(item.vod_id),
        title: item.vod_name || '',
        cover: item.vod_pic || '',
        remarks: item.vod_remarks || '',
        routes: parseVodPlayRoutes(item),
      };
    },

    async resolveStream(episodeUrl) {
      return {
        url: episodeUrl,
        type: detectStreamType(episodeUrl),
        headers: baseHeaders,
      };
    },

    async healthCheck(ctx) {
      const url = new URL(apiUrl);
      url.searchParams.set('ac', 'list');
      url.searchParams.set('pg', '1');
      const start = Date.now();
      const resp = await ctx.fetch(url.toString(), { headers: baseHeaders }, 7000);
      const latencyMs = Date.now() - start;
      if (!resp.ok) {
        return { ok: false, latencyMs, message: `HTTP ${resp.status}` };
      }
      const data = await resp.json().catch(() => null);
      const ok = Boolean(data && (Array.isArray(data.list) || data.code === 1));
      return {
        ok,
        latencyMs,
        message: ok ? '接口响应正常' : '返回结构非标准 MacCMS JSON',
      };
    },
  };
}

/**
 * Adapter for declarative HTML/Regex scraper rules (*.source.json with type: "html-rule").
 */
function buildHtmlRuleAdapter(rule) {
  const baseHeaders = sanitizeHeaderMap({
    Referer: rule.baseUrl ? `${rule.baseUrl.replace(/\/$/, '')}/` : undefined,
    ...(rule.headers || {}),
  });

  return {
    manifest: {
      id: rule.id,
      name: rule.name,
      version: rule.version || '1.0.0',
      type: 'html-rule',
      baseUrl: rule.baseUrl || '',
      priority: Number(rule.priority ?? 60),
      enabled: rule.enabled !== false,
      description: rule.description || '声明式 HTML/正则解析规则',
      headers: baseHeaders,
    },

    async search(keyword, ctx) {
      const searchCfg = rule.search || {};
      const searchUrl = resolveTemplate(searchCfg.url, { keyword, baseUrl: rule.baseUrl });
      const resp = await ctx.fetch(searchUrl, {
        method: searchCfg.method || 'GET',
        headers: baseHeaders,
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const html = await resp.text();
      const regex = new RegExp(searchCfg.itemRegex, 'gis');
      const results = [];
      let m;
      while ((m = regex.exec(html)) !== null && results.length < 24) {
        const id = (m[searchCfg.idGroup ?? 1] || '').trim();
        const title = (m[searchCfg.titleGroup ?? 2] || '').replace(/<[^>]+>/g, '').trim();
        const cover = searchCfg.coverGroup ? absUrl((m[searchCfg.coverGroup] || '').trim(), rule.baseUrl) : '';
        if (id && title) {
          results.push({ id, title, cover, remarks: '' });
        }
      }
      return results;
    },

    async getDetail(sourceAnimeId, ctx) {
      const detailCfg = rule.detail || {};
      const detailUrl = detailCfg.url
        ? resolveTemplateRaw(detailCfg.url, { id: sourceAnimeId, baseUrl: rule.baseUrl })
        : absUrl(sourceAnimeId, rule.baseUrl);
      const resp = await ctx.fetch(detailUrl, { headers: baseHeaders });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const html = await resp.text();

      const routes = [];
      if (detailCfg.routeBlockRegex) {
        const blockRegex = new RegExp(detailCfg.routeBlockRegex, 'gis');
        let bm;
        let idx = 0;
        while ((bm = blockRegex.exec(html)) !== null) {
          idx++;
          const routeName = (bm[detailCfg.routeNameGroup ?? 1] || `线路 ${idx}`).replace(/<[^>]+>/g, '').trim();
          const blockHtml = bm[detailCfg.routeBodyGroup ?? 2] || bm[0];
          const episodes = extractEpisodesByRegex(blockHtml, detailCfg, rule.baseUrl);
          if (episodes.length > 0) routes.push({ name: routeName, episodes });
        }
      } else {
        const episodes = extractEpisodesByRegex(html, detailCfg, rule.baseUrl);
        if (episodes.length > 0) routes.push({ name: '默认线路', episodes });
      }

      return {
        id: String(sourceAnimeId),
        title: '',
        routes,
      };
    },

    async resolveStream(episodeUrl, ctx) {
      const streamCfg = rule.stream || {};
      const targetUrl = absUrl(episodeUrl, rule.baseUrl);
      if (streamCfg.mode === 'direct' || /\.(?:m3u8|mp4)(?:$|\?)/i.test(targetUrl)) {
        return {
          url: targetUrl,
          type: detectStreamType(targetUrl),
          headers: sanitizeHeaderMap({ ...baseHeaders, ...(streamCfg.headers || {}) }),
        };
      }

      const resp = await ctx.fetch(targetUrl, { headers: baseHeaders });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const html = await resp.text();

      let matchedUrl = '';
      if (streamCfg.regex) {
        const m = new RegExp(streamCfg.regex, 'i').exec(html);
        if (m) matchedUrl = m[streamCfg.urlGroup ?? 1] || '';
      }
      if (!matchedUrl) {
        // Fallback: sniff standard player_aaaa JSON or direct .m3u8/.mp4 URL
        const playerJsonMatch = /player_aaaa\s*=\s*(\{[\s\S]*?\})\s*(?:;|<\/script>)/i.exec(html);
        if (playerJsonMatch) {
          try {
            const parsed = JSON.parse(playerJsonMatch[1]);
            if (parsed.url) matchedUrl = parsed.url;
          } catch {
            // ignore
          }
        }
      }
      if (!matchedUrl) {
        const sniff = /(https?:\/\/[^"'\\\s<>]+\.(?:m3u8|mp4)(?:\?[^"'\\\s<>]*)?)/i.exec(html);
        if (sniff) matchedUrl = sniff[1];
      }

      if (!matchedUrl) {
        throw new Error('未能从播放页解析到视频流地址');
      }

      matchedUrl = matchedUrl.replace(/\\\//g, '/');
      if (streamCfg.base64Decode) {
        matchedUrl = Buffer.from(matchedUrl, 'base64').toString('utf8');
      }
      if (streamCfg.urlDecode) {
        matchedUrl = decodeURIComponent(matchedUrl);
      }

      return {
        url: absUrl(matchedUrl, targetUrl),
        type: detectStreamType(matchedUrl),
        headers: sanitizeHeaderMap({
          Referer: targetUrl,
          ...baseHeaders,
          ...(streamCfg.headers || {}),
        }),
      };
    },

    async healthCheck(ctx) {
      const start = Date.now();
      const resp = await ctx.fetch(rule.baseUrl, { method: 'GET', headers: baseHeaders }, 7000);
      const latencyMs = Date.now() - start;
      return {
        ok: resp.status >= 200 && resp.status < 400,
        latencyMs,
        message: resp.ok ? '站点可达' : `HTTP ${resp.status}`,
      };
    },
  };
}

function extractEpisodesByRegex(html, detailCfg, baseUrl) {
  const epRegex = new RegExp(detailCfg.episodeRegex, 'gis');
  const episodes = [];
  let em;
  let i = 0;
  while ((em = epRegex.exec(html)) !== null) {
    i++;
    const rawUrl = (em[detailCfg.episodeUrlGroup ?? 1] || '').trim();
    const rawTitle = (em[detailCfg.episodeTitleGroup ?? 2] || `第 ${i} 集`).replace(/<[^>]+>/g, '').trim();
    if (!rawUrl) continue;
    episodes.push({
      number: extractEpisodeNumber(rawTitle, i),
      title: rawTitle,
      url: absUrl(rawUrl, baseUrl),
    });
  }
  return episodes;
}

/**
 * Adapter for static catalog JSON rules (type: "static") — great for NAS/personal playlists.
 */
function buildStaticAdapter(rule) {
  const baseHeaders = sanitizeHeaderMap(rule.headers || {});
  const items = Array.isArray(rule.items) ? rule.items : [];

  return {
    manifest: {
      id: rule.id,
      name: rule.name,
      version: rule.version || '1.0.0',
      type: 'static',
      baseUrl: rule.baseUrl || '',
      priority: Number(rule.priority ?? 80),
      enabled: rule.enabled !== false,
      description: rule.description || '静态片单规则源',
      headers: baseHeaders,
    },

    async search(keyword) {
      const q = String(keyword || '').trim().toLowerCase();
      return items
        .filter((it) => !q || String(it.title || '').toLowerCase().includes(q) || titleSimilarity(it.title, q) > 0.35)
        .map((it) => ({
          id: String(it.id),
          title: it.title,
          cover: it.cover || '',
          remarks: it.remarks || '',
          routes: it.routes || [],
        }));
    },

    async getDetail(sourceAnimeId) {
      const found = items.find((it) => String(it.id) === String(sourceAnimeId));
      if (!found) throw new Error('条目不存在');
      return {
        id: String(found.id),
        title: found.title,
        cover: found.cover || '',
        routes: found.routes || [],
      };
    },

    async resolveStream(episodeUrl) {
      return {
        url: episodeUrl,
        type: detectStreamType(episodeUrl),
        headers: baseHeaders,
      };
    },

    async healthCheck() {
      return { ok: true, latencyMs: 1, message: `已加载 ${items.length} 条本地/静态片单` };
    },
  };
}

export function createSourceManager(config, store, proxyService, getServerOrigin) {
  const loaded = new Map();

  function buildContext(manifest) {
    return {
      serverOrigin: getServerOrigin(),
      baseUrl: manifest?.baseUrl || '',
      headers: manifest?.headers || {},
      extractEpisodeNumber,
      fetch: (url, opts = {}, timeoutMs = 10000) =>
        fetchWithTimeout(
          url,
          {
            ...opts,
            headers: {
              ...(manifest?.headers || {}),
              ...(opts.headers || {}),
            },
          },
          timeoutMs
        ),
    };
  }

  async function loadSingleFile(filePath, scope) {
    const ext = path.extname(filePath).toLowerCase();
    const baseName = path.basename(filePath);
    if (baseName.startsWith('_') || baseName.endsWith('.example')) return null;

    if (baseName.endsWith('.source.json')) {
      const raw = fs.readFileSync(filePath, 'utf8');
      const rule = JSON.parse(raw);
      if (!rule.id || !rule.name || !rule.type) {
        throw new Error(`Rule ${baseName} missing required fields (id, name, type)`);
      }
      let adapter;
      if (rule.type === 'maccms') adapter = buildMacCmsAdapter(rule);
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
          if (plugin) {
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
    };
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
    return {
      sourceId: plugin.manifest.id,
      sourceName: plugin.manifest.name,
      latencyMs,
      items,
    };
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

  async function getSourceDetail(sourceId, sourceAnimeId) {
    const plugin = getPlugin(sourceId);
    if (!plugin) throw new Error(`未找到动漫源: ${sourceId}`);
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
    return {
      sourceId: plugin.manifest.id,
      sourceName: plugin.manifest.name,
      id: String(detail.id || sourceAnimeId),
      title: detail.title || '',
      cover: detail.cover || '',
      routes,
    };
  }

  async function resolveStream(sourceId, episodeUrl) {
    const plugin = getPlugin(sourceId);
    if (!plugin) throw new Error(`未找到动漫源: ${sourceId}`);
    const ctx = buildContext(plugin.manifest);
    const resolved = plugin.resolveStream
      ? await plugin.resolveStream(episodeUrl, ctx)
      : { url: episodeUrl, type: detectStreamType(episodeUrl), headers: plugin.manifest.headers || {} };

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

    return {
      sourceId: plugin.manifest.id,
      sourceName: plugin.manifest.name,
      rawUrl: resolved.url,
      proxyPath: session.proxyPath,
      proxyUrl: `${getServerOrigin()}${session.proxyPath}`,
      type: session.isHls ? 'hls' : streamType,
      headers,
      quality: resolved.quality || '',
      note: resolved.note || '',
    };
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
      store.upsertSourceState(sourceId, {
        health_status: healthStatus,
        latency_ms: latencyMs,
        last_checked_at: Date.now(),
        last_error: result.ok ? '' : result.message || '检测失败',
      });
      return {
        sourceId,
        ok: Boolean(result.ok),
        healthStatus,
        latencyMs,
        message: result.message || (result.ok ? '可用' : '不可用'),
      };
    } catch (err) {
      const latencyMs = Date.now() - start;
      store.upsertSourceState(sourceId, {
        health_status: 'error',
        latency_ms: latencyMs,
        last_checked_at: Date.now(),
        last_error: err.message,
      });
      return {
        sourceId,
        ok: false,
        healthStatus: 'error',
        latencyMs,
        message: err.message,
      };
    }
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

  async function saveCustomSource({ fileName, content }) {
    const safeName = path.basename(String(fileName || '').trim()).replace(/[^a-zA-Z0-9._-]/g, '-');
    if (!safeName || (!safeName.endsWith('.source.json') && !safeName.endsWith('.source.mjs'))) {
      throw new Error('文件名必须以 .source.json 或 .source.mjs 结尾');
    }
    if (safeName.startsWith('_')) {
      throw new Error('文件名不能以下划线开头');
    }
    if (safeName.endsWith('.source.json')) {
      const parsed = JSON.parse(content);
      if (!parsed.id || !parsed.name || !parsed.type) {
        throw new Error('JSON 规则必须包含 id、name 和 type 字段');
      }
    }
    const targetPath = path.join(config.userSourcesDir, safeName);
    fs.writeFileSync(targetPath, String(content), 'utf8');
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
    return store.upsertSourceState(sourceId, { enabled: Boolean(enabled) });
  }

  function setSourcePriority(sourceId, priority) {
    return store.upsertSourceState(sourceId, { priority: Number(priority) });
  }

  return {
    reload,
    listSources,
    getPlugin,
    searchSingleSource,
    searchAcrossSources,
    getSourceDetail,
    resolveStream,
    checkHealth,
    checkAllHealth,
    readSourceFile,
    saveCustomSource,
    deleteCustomSource,
    setSourceEnabled,
    setSourcePriority,
  };
}
