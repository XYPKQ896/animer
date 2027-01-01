import { sanitizeHeaderMap } from '../../utils/http.js';
import { queryJsonPathAll, queryJsonPathOne } from '../../utils/jsonpath.js';
import { guessStreamType, isDirectMediaUrl, sniffStreamFromPlayPage } from '../../utils/streamSniffer.js';
import { extractEpisodeNumber, titleSimilarity } from '../../utils/text.js';
import { decodeHtmlEntities, getTextContent, parseHtml, queryXPath, queryXPathHref, queryXPathText } from '../../utils/xpath.js';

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

function replaceAtVars(str, vars = {}, encodeValues = false) {
  let out = String(str || '');
  // Sort keys longest-first so @episodeIndex matches before @episode
  const keys = Object.keys(vars).sort((a, b) => b.length - a.length);
  for (const key of keys) {
    const val = vars[key];
    if (val === undefined || val === null) continue;
    const replacement = encodeValues ? encodeURIComponent(String(val)) : String(val);
    out = out.split(`@${key}`).join(replacement);
  }
  return out;
}

function absUrl(maybeRelative, baseUrl) {
  if (!maybeRelative) return '';
  const cleaned = String(maybeRelative).trim();
  if (!cleaned) return '';
  try {
    return new URL(cleaned, baseUrl).toString();
  } catch {
    return cleaned;
  }
}

export function detectStreamType(url = '') {
  return guessStreamType(url);
}

function splitDelimitedRoutes(playFromStr, playUrlStr, {
  roadSep = '$$$',
  episodeSep = '#',
  fieldSep = '$',
  preferM3u8 = true,
} = {}) {
  const froms = String(playFromStr || '默认线路').split(roadSep);
  const urls = String(playUrlStr || '').split(roadSep);
  const routes = [];

  for (let i = 0; i < urls.length; i++) {
    const routeName = (froms[i] || `线路 ${i + 1}`).trim();
    const rawBlock = (urls[i] || '').trim();
    if (!rawBlock) continue;

    const episodes = [];
    const entries = rawBlock.split(episodeSep).filter(Boolean);
    entries.forEach((entry, idx) => {
      const sepIdx = entry.indexOf(fieldSep);
      const label = sepIdx >= 0 ? entry.slice(0, sepIdx).trim() : `第 ${idx + 1} 集`;
      const epUrl = sepIdx >= 0 ? entry.slice(sepIdx + fieldSep.length).trim() : entry.trim();
      if (!epUrl) return;
      episodes.push({
        number: extractEpisodeNumber(label, idx + 1),
        title: label || `第 ${idx + 1} 集`,
        url: epUrl,
      });
    });

    if (episodes.length > 0) {
      const isM3u8Route = episodes.some((e) => /\.m3u8/i.test(e.url));
      routes.push({ name: routeName, isM3u8Route, episodes });
    }
  }

  if (preferM3u8) {
    routes.sort((a, b) => Number(b.isM3u8Route) - Number(a.isM3u8Route));
  }
  return routes.map(({ name, episodes }) => ({ name, episodes }));
}

function extractXmlTag(block, tag) {
  const re = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, 'i');
  const m = re.exec(block);
  if (!m) return '';
  return decodeHtmlEntities(m[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')).trim();
}

function parseMacCmsXmlVideos(xmlText, preferM3u8 = true) {
  const videos = [];
  const videoRegex = /<video\b[^>]*>([\s\S]*?)<\/video>/gi;
  let vm;
  while ((vm = videoRegex.exec(xmlText)) !== null && videos.length < 24) {
    const block = vm[1];
    const id = extractXmlTag(block, 'id');
    const title = extractXmlTag(block, 'name');
    const cover = extractXmlTag(block, 'pic');
    const remarks = extractXmlTag(block, 'note');
    const year = extractXmlTag(block, 'year');

    const routes = [];
    const ddRegex = /<dd\b[^>]*flag=["']([^"']*)["'][^>]*>([\s\S]*?)<\/dd>/gi;
    let dm;
    while ((dm = ddRegex.exec(block)) !== null) {
      const flag = decodeHtmlEntities(dm[1] || '').trim() || `线路 ${routes.length + 1}`;
      const rawUrls = decodeHtmlEntities(dm[2].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')).trim();
      const parsed = splitDelimitedRoutes(flag, rawUrls, { preferM3u8: false });
      routes.push(...parsed);
    }

    if (preferM3u8) {
      routes.sort((a, b) => {
        const aM3u8 = a.episodes.some((e) => /\.m3u8/i.test(e.url)) ? 1 : 0;
        const bM3u8 = b.episodes.some((e) => /\.m3u8/i.test(e.url)) ? 1 : 0;
        return bM3u8 - aM3u8;
      });
    }

    if (id && title) {
      videos.push({ id, title, cover, remarks, year, routes });
    }
  }
  return videos;
}

/**
 * Adapter for standard MacCMS / AppleCMS VOD APIs (supports BOTH JSON and XML endpoints,
 * compatible with TVBox type 0/1 and ZyPlayer subscriptions).
 */
export function buildMacCmsAdapter(rule) {
  const apiUrl = rule.apiUrl;
  const baseHeaders = sanitizeHeaderMap(rule.headers || {});
  const preferM3u8 = rule.preferM3u8 !== false;

  async function fetchVodItems(params, ctx) {
    const url = new URL(apiUrl);
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
    }
    const resp = await ctx.fetch(url.toString(), { headers: baseHeaders });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const text = await resp.text();
    const trimmed = text.trimStart();

    if (trimmed.startsWith('<') || rule.maccmsFormat === 'xml') {
      return parseMacCmsXmlVideos(text, preferM3u8);
    }

    const data = JSON.parse(text);
    const list = Array.isArray(data.list) ? data.list : [];
    return list.slice(0, 24).map((item) => ({
      id: String(item.vod_id),
      title: item.vod_name || '',
      cover: item.vod_pic || '',
      remarks: item.vod_remarks || '',
      year: item.vod_year || '',
      routes: splitDelimitedRoutes(item.vod_play_from, item.vod_play_url, { preferM3u8 }),
    }));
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
      description: rule.description || 'MacCMS JSON/XML API 动漫源规则',
      headers: baseHeaders,
    },

    async search(keyword, ctx) {
      const params = { ac: 'detail', wd: keyword };
      if (rule.typeFilter) params.t = String(rule.typeFilter);
      return fetchVodItems(params, ctx);
    },

    async getDetail(sourceAnimeId, ctx) {
      const items = await fetchVodItems({ ac: 'detail', ids: String(sourceAnimeId) }, ctx);
      const item = items[0];
      if (!item) throw new Error('未找到对应条目');
      return item;
    },

    async resolveStream(episodeUrl, ctx) {
      if (isDirectMediaUrl(episodeUrl)) {
        return {
          url: episodeUrl,
          type: detectStreamType(episodeUrl),
          headers: baseHeaders,
        };
      }
      // If a MacCMS route points to a web play URL instead of raw .m3u8, sniff it automatically
      const sniffed = await sniffStreamFromPlayPage(episodeUrl, ctx, { headers: baseHeaders });
      if (sniffed.url) {
        return {
          url: sniffed.url,
          type: sniffed.type,
          headers: sniffed.headers,
        };
      }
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
      const text = await resp.text();
      const trimmed = text.trimStart();
      if (trimmed.startsWith('<')) {
        const ok = /<rss|<list|<video/i.test(trimmed);
        return { ok, latencyMs, message: ok ? 'XML 接口响应正常' : '返回内容非标准 MacCMS XML' };
      }
      let data = null;
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
      const ok = Boolean(data && (Array.isArray(data.list) || data.code === 1));
      return {
        ok,
        latencyMs,
        message: ok ? 'JSON 接口响应正常' : '返回结构非标准 MacCMS JSON',
      };
    },
  };
}

/**
 * Adapter for Kazumi Community Rules (supports BOTH classic XPath rules and
 * Kazumi API Level 8/9 JSON rules: XPath/XPath, API/API, XPath/API, API/XPath).
 */
export function buildKazumiAdapter(rule) {
  const kz = rule.kazumi || rule;
  const baseURL = String(kz.baseURL || rule.baseUrl || '').trim();
  const searchMode = String(kz.searchMode || (kz.searchApiConfig ? 'api' : 'xpath')).toLowerCase();
  const chapterMode = String(kz.chapterMode || (kz.chapterApiConfig ? 'api' : 'xpath')).toLowerCase();

  const defaultHeaders = sanitizeHeaderMap({
    ...(baseURL ? { Referer: baseURL.endsWith('/') ? baseURL : `${baseURL}/` } : {}),
    ...(kz.referer ? { Referer: kz.referer } : {}),
    ...(kz.userAgent ? { 'User-Agent': kz.userAgent } : {}),
    ...(rule.headers || {}),
  });

  async function executeKazumiApiRequest(reqCfg, vars, ctx) {
    const method = String(reqCfg.method || 'GET').toUpperCase();
    const rawUrl = replaceAtVars(reqCfg.url || '', vars, true);
    const fullUrl = new URL(absUrl(rawUrl, baseURL));

    if (reqCfg.query && typeof reqCfg.query === 'object') {
      for (const [k, v] of Object.entries(reqCfg.query)) {
        fullUrl.searchParams.set(k, replaceAtVars(String(v), vars, false));
      }
    }

    const reqHeaders = sanitizeHeaderMap({
      ...defaultHeaders,
      ...(reqCfg.headers || {}),
    });

    const fetchOpts = { method, headers: reqHeaders };
    if (method === 'POST') {
      const bodyType = String(reqCfg.bodyType || 'none').toLowerCase();
      if (bodyType === 'json' && reqCfg.body !== undefined) {
        const rendered =
          typeof reqCfg.body === 'string'
            ? replaceAtVars(reqCfg.body, vars, false)
            : JSON.stringify(
                JSON.parse(replaceAtVars(JSON.stringify(reqCfg.body), vars, false))
              );
        fetchOpts.headers['Content-Type'] = 'application/json';
        fetchOpts.body = rendered;
      } else if (bodyType === 'form' && reqCfg.body !== undefined) {
        const form = new URLSearchParams();
        if (typeof reqCfg.body === 'object' && reqCfg.body !== null) {
          for (const [k, v] of Object.entries(reqCfg.body)) {
            form.set(k, replaceAtVars(String(v), vars, false));
          }
        } else {
          const str = replaceAtVars(String(reqCfg.body), vars, false);
          for (const [k, v] of new URLSearchParams(str).entries()) {
            form.set(k, v);
          }
        }
        fetchOpts.headers['Content-Type'] = 'application/x-www-form-urlencoded';
        fetchOpts.body = form.toString();
      }
    }

    const resp = await ctx.fetch(fullUrl.toString(), fetchOpts, 12000);
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    return resp.json();
  }

  return {
    manifest: {
      id: rule.id,
      name: rule.name || kz.name,
      version: String(rule.version || kz.version || '1.0'),
      type: 'kazumi',
      baseUrl: baseURL,
      priority: Number(rule.priority ?? 40),
      enabled: rule.enabled !== false,
      description:
        rule.description ||
        `Kazumi 社区规则 (${searchMode.toUpperCase()}/${chapterMode.toUpperCase()}${kz.useWebview ? ' · 支持嗅探' : ''})`,
      headers: defaultHeaders,
    },

    async search(keyword, ctx) {
      if (searchMode === 'api' && kz.searchApiConfig) {
        const cfg = kz.searchApiConfig;
        const json = await executeKazumiApiRequest(cfg.request || {}, { keyword }, ctx);
        const list = queryJsonPathAll(json, cfg.listPath || '$.data[*]');
        const results = [];
        for (const item of list.slice(0, 24)) {
          const nameVal = queryJsonPathOne(item, cfg.namePath || '$.name');
          const srcVal = queryJsonPathOne(item, cfg.sourcePath || '$.url');
          if (!nameVal || srcVal === undefined || srcVal === null || srcVal === '') continue;
          let finalSource = String(srcVal);
          if (cfg.sourceTemplate) {
            finalSource = replaceAtVars(cfg.sourceTemplate, { source: finalSource }, true);
          } else if (chapterMode === 'xpath') {
            finalSource = absUrl(finalSource, baseURL);
          }
          results.push({
            id: finalSource,
            title: String(nameVal).trim(),
            cover: '',
            remarks: 'Kazumi API',
          });
        }
        return results;
      }

      // Classic Kazumi XPath Search
      const searchUrlRaw = String(kz.searchURL || '');
      if (!searchUrlRaw) throw new Error('Kazumi 规则缺少 searchURL');

      let resp;
      if (kz.usePost) {
        const parsedUrl = new URL(searchUrlRaw.replace(/@keyword/g, encodeURIComponent(keyword)));
        const postTarget = `${parsedUrl.origin}${parsedUrl.pathname}`;
        const formBody = parsedUrl.searchParams.toString();
        resp = await ctx.fetch(
          postTarget,
          {
            method: 'POST',
            headers: {
              ...defaultHeaders,
              'Content-Type': 'application/x-www-form-urlencoded',
            },
            body: formBody,
          },
          12000
        );
      } else {
        const target = searchUrlRaw.replace(/@keyword/g, encodeURIComponent(keyword));
        resp = await ctx.fetch(target, { headers: defaultHeaders }, 12000);
      }
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const html = await resp.text();
      const doc = parseHtml(html);

      const listNodes = queryXPath(doc, kz.searchList);
      const results = [];
      for (const node of listNodes.slice(0, 24)) {
        const title = queryXPathText(node, kz.searchName);
        const rawHref = queryXPathHref(node, kz.searchResult);
        if (!title || !rawHref) continue;
        const imgHit = queryXPathHref(node, './/img/@data-original | .//img/@src');
        results.push({
          id: absUrl(rawHref, baseURL),
          title,
          cover: imgHit ? absUrl(imgHit, baseURL) : '',
          remarks: 'Kazumi XPath',
        });
      }
      return results;
    },

    async getDetail(sourceAnimeId, ctx) {
      if (chapterMode === 'api' && kz.chapterApiConfig) {
        const cfg = kz.chapterApiConfig;
        const json = await executeKazumiApiRequest(cfg.request || {}, { source: sourceAnimeId }, ctx);

        // Extract optional response variables (e.g., { slug: "$.data.slug" })
        const respVars = { source: sourceAnimeId };
        if (cfg.variables && typeof cfg.variables === 'object') {
          for (const [varName, jp] of Object.entries(cfg.variables)) {
            const val = queryJsonPathOne(json, jp);
            if (val !== undefined && val !== null) respVars[varName] = String(val);
          }
        }

        const buildEpisodePageUrl = (rawEpUrl, rIdx, eIdx) => {
          if (cfg.episodePage && cfg.episodePage.url) {
            const pageVars = {
              ...respVars,
              episodeUrl: rawEpUrl || '',
              roadIndex: String(rIdx),
              roadNumber: String(rIdx + 1),
              episodeIndex: String(eIdx),
              episodeNumber: String(eIdx + 1),
            };
            const urlObj = new URL(absUrl(replaceAtVars(cfg.episodePage.url, pageVars, false), baseURL));
            if (cfg.episodePage.query && typeof cfg.episodePage.query === 'object') {
              for (const [qk, qv] of Object.entries(cfg.episodePage.query)) {
                urlObj.searchParams.set(qk, replaceAtVars(String(qv), pageVars, false));
              }
            }
            return urlObj.toString();
          }
          return absUrl(rawEpUrl, baseURL);
        };

        const routes = [];
        if (String(cfg.format || 'nested').toLowerCase() === 'delimited') {
          const namesStr = queryJsonPathOne(json, cfg.roadNamesPath || '$.list[0].vod_play_from') || '';
          const urlsStr = queryJsonPathOne(json, cfg.roadEpisodesPath || '$.list[0].vod_play_url') || '';
          const parsedRoutes = splitDelimitedRoutes(namesStr, urlsStr, {
            roadSep: cfg.roadSeparator || '$$$',
            episodeSep: cfg.episodeSeparator || '#',
            fieldSep: cfg.fieldSeparator || '$',
            preferM3u8: false,
          });
          parsedRoutes.forEach((r, rIdx) => {
            routes.push({
              name: r.name,
              episodes: r.episodes.map((ep, eIdx) => ({
                ...ep,
                url: buildEpisodePageUrl(ep.url, rIdx, eIdx),
              })),
            });
          });
        } else {
          const roadNodes = queryJsonPathAll(json, cfg.roadsPath || '$.data.playSources[*]');
          roadNodes.forEach((roadObj, rIdx) => {
            const rName = cfg.roadNamePath
              ? String(queryJsonPathOne(roadObj, cfg.roadNamePath) || `线路 ${rIdx + 1}`)
              : `线路 ${rIdx + 1}`;
            const epNodes = queryJsonPathAll(roadObj, cfg.episodesPath || '$.episodes[*]');
            const episodes = [];
            epNodes.forEach((epObj, eIdx) => {
              const epTitle = String(
                queryJsonPathOne(epObj, cfg.episodeNamePath || '$.name') || `第 ${eIdx + 1} 集`
              ).trim();
              const rawEpUrl = cfg.episodeUrlPath
                ? String(queryJsonPathOne(epObj, cfg.episodeUrlPath) || '')
                : '';
              const finalUrl = buildEpisodePageUrl(rawEpUrl, rIdx, eIdx);
              if (!finalUrl) return;
              episodes.push({
                number: extractEpisodeNumber(epTitle, eIdx + 1),
                title: epTitle,
                url: finalUrl,
              });
            });
            if (episodes.length > 0) routes.push({ name: rName, episodes });
          });
        }

        return { id: String(sourceAnimeId), title: '', routes };
      }

      // Classic Kazumi XPath Chapter Extraction
      const detailUrl = absUrl(sourceAnimeId, baseURL);
      const resp = await ctx.fetch(detailUrl, { headers: defaultHeaders }, 12000);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const html = await resp.text();
      const doc = parseHtml(html);

      const roadNodes = queryXPath(doc, kz.chapterRoads);
      const routes = [];
      roadNodes.forEach((roadNode, rIdx) => {
        const epNodes = queryXPath(roadNode, kz.chapterResult);
        const episodes = [];
        epNodes.forEach((epNode, eIdx) => {
          const epTitle = getTextContent(epNode).replace(/\s+/g, ' ').trim() || `第 ${eIdx + 1} 集`;
          const rawHref =
            epNode.type === 'attr'
              ? epNode.value
              : epNode.attrs?.href || queryXPathHref(epNode, './/@href');
          if (!rawHref) return;
          episodes.push({
            number: extractEpisodeNumber(epTitle, eIdx + 1),
            title: epTitle,
            url: absUrl(rawHref, baseURL),
          });
        });
        if (episodes.length > 0) {
          routes.push({ name: `播放列表 ${rIdx + 1}`, episodes });
        }
      });

      return { id: String(sourceAnimeId), title: '', routes };
    },

    async resolveStream(episodeUrl, ctx) {
      const targetUrl = absUrl(episodeUrl, baseURL);
      const streamHeaders = sanitizeHeaderMap({
        ...defaultHeaders,
        ...(kz.referer ? { Referer: kz.referer } : { Referer: targetUrl }),
      });

      const sniffed = await sniffStreamFromPlayPage(targetUrl, ctx, { headers: streamHeaders });
      if (sniffed.url) {
        return {
          url: sniffed.url,
          type: sniffed.type,
          headers: sniffed.headers,
          note: `已通过 Kazumi 规则自动嗅探视频流 (${sniffed.sniffedBy})`,
        };
      }

      // Return structured WebView sniff hint for JS-obfuscated players on macOS Animer.app
      return {
        url: null,
        needsWebviewSniff: true,
        playPageUrl: targetUrl,
        headers: streamHeaders,
        note: '该 Kazumi 播放页采用动态 JS 加载视频流，将尝试通过原生 WebView 嗅探。',
      };
    },

    async healthCheck(ctx) {
      const probeUrl = baseURL || kz.searchApiConfig?.request?.url;
      if (!probeUrl) return { ok: false, latencyMs: 0, message: '规则未配置 baseURL' };
      const start = Date.now();
      const resp = await ctx.fetch(probeUrl, { method: 'GET', headers: defaultHeaders }, 7000);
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
 * Adapter for declarative HTML/Regex scraper rules (*.source.json with type: "html-rule").
 */
export function buildHtmlRuleAdapter(rule) {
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

      return { id: String(sourceAnimeId), title: '', routes };
    },

    async resolveStream(episodeUrl, ctx) {
      const streamCfg = rule.stream || {};
      const targetUrl = absUrl(episodeUrl, rule.baseUrl);
      if (streamCfg.mode === 'direct' || isDirectMediaUrl(targetUrl)) {
        return {
          url: targetUrl,
          type: detectStreamType(targetUrl),
          headers: sanitizeHeaderMap({ ...baseHeaders, ...(streamCfg.headers || {}) }),
        };
      }

      if (streamCfg.regex) {
        const resp = await ctx.fetch(targetUrl, { headers: baseHeaders });
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const html = await resp.text();
        const m = new RegExp(streamCfg.regex, 'i').exec(html);
        if (m && m[streamCfg.urlGroup ?? 1]) {
          let matchedUrl = m[streamCfg.urlGroup ?? 1].replace(/\\\//g, '/');
          if (streamCfg.base64Decode) matchedUrl = Buffer.from(matchedUrl, 'base64').toString('utf8');
          if (streamCfg.urlDecode) matchedUrl = decodeURIComponent(matchedUrl);
          return {
            url: absUrl(matchedUrl, targetUrl),
            type: detectStreamType(matchedUrl),
            headers: sanitizeHeaderMap({ Referer: targetUrl, ...baseHeaders, ...(streamCfg.headers || {}) }),
          };
        }
      }

      const sniffed = await sniffStreamFromPlayPage(targetUrl, ctx, {
        headers: sanitizeHeaderMap({ ...baseHeaders, ...(streamCfg.headers || {}) }),
      });
      if (sniffed.url) {
        return { url: sniffed.url, type: sniffed.type, headers: sniffed.headers };
      }
      throw new Error('未能从播放页解析到视频流地址');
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

/**
 * Adapter for static catalog JSON rules (type: "static") — great for NAS/personal playlists.
 */
export function buildStaticAdapter(rule) {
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

export function looksLikeRawKazumiRule(obj) {
  if (!obj || typeof obj !== 'object') return false;
  return Boolean(
    obj.name &&
      (obj.searchList || obj.chapterRoads || obj.searchApiConfig || obj.chapterApiConfig || (obj.baseURL && obj.searchURL))
  );
}
