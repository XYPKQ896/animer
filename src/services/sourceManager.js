import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { fetchWithTimeout, sanitizeHeaderMap } from '../utils/http.js';
import { queryJsonPathAll, queryJsonPathOne } from '../utils/jsonpath.js';
import { guessStreamType, isDirectMediaUrl, sniffStreamFromPlayPage } from '../utils/streamSniffer.js';
import {
  buildSearchKeywords,
  extractEpisodeNumber,
  extractSeasonNumber,
  scoreCandidateMatch,
  titleSimilarity,
} from '../utils/text.js';
import { decodeHtmlEntities, getTextContent, parseHtml, queryXPath, queryXPathHref, queryXPathText } from '../utils/xpath.js';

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

function detectStreamType(url = '') {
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
function buildMacCmsAdapter(rule) {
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
function buildKazumiAdapter(rule) {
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

function looksLikeRawKazumiRule(obj) {
  if (!obj || typeof obj !== 'object') return false;
  return Boolean(
    obj.name &&
      (obj.searchList || obj.chapterRoads || obj.searchApiConfig || obj.chapterApiConfig || (obj.baseURL && obj.searchURL))
  );
}

export function createSourceManager(config, store, proxyService, getServerOrigin) {
  const loaded = new Map();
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
    const contentStr = String(content ?? '');
    if (Buffer.byteLength(contentStr, 'utf8') > 512 * 1024) {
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
    getPlugin,
    searchSingleSource,
    searchAcrossSources,
    smartMatchAcrossSources,
    getSourceDetail,
    resolveStream,
    checkHealth,
    checkAllHealth,
    readSourceFile,
    saveCustomSource,
    deleteCustomSource,
    setSourceEnabled,
    setSourcePriority,
    reorderSources,
    clearRuntimeCache,
  };
}
