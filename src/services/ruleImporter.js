/**
 * Universal Community Rule Importer for Animer.
 *
 * Automatically detects, validates, previews, and converts popular community rule formats:
 * 1. Kazumi Rule JSON (single rule, array of rules, Base64 share string, or KazumiRules repo index.json URL)
 * 2. TVBox / CatVod / ZyPlayer VOD subscriptions ({ sites: [...] }, { tbl_site: [...] }, array of MacCMS JSON/XML sites)
 * 3. Animer native rules (maccms / kazumi / html-rule / static)
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fetchWithTimeout, isHttpUrl, sanitizeHeaderMap } from '../utils/http.js';
import { assertSafeUpstreamUrl } from '../utils/ssrf.js';

function slugifyId(name, fallbackPrefix = 'src') {
  const ascii = String(name || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  const hash = crypto.createHash('sha1').update(String(name || Math.random())).digest('hex').slice(0, 6);
  return ascii ? `${fallbackPrefix}-${ascii}-${hash}` : `${fallbackPrefix}-${hash}`;
}

function tryDecodeKazumiBase64(rawText) {
  const trimmed = String(rawText || '').trim();
  if (!trimmed || trimmed.startsWith('{') || trimmed.startsWith('[')) return trimmed;
  // Kazumi share strings are base64-encoded JSON (sometimes prefixed with kazumi://)
  const stripped = trimmed.replace(/^kazumi:\/\//i, '').replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/=_-]{16,}$/.test(stripped)) return trimmed;
  try {
    const normalized = stripped.replace(/-/g, '+').replace(/_/g, '/');
    const decoded = Buffer.from(normalized, 'base64').toString('utf8').trim();
    if (decoded.startsWith('{') || decoded.startsWith('[')) {
      return decoded;
    }
  } catch {
    // not base64
  }
  return trimmed;
}

function stripJsonComments(text) {
  // TVBox configs often contain // comments or trailing commas
  let out = '';
  let inStr = false;
  let escape = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];
    if (inStr) {
      out += ch;
      if (escape) {
        escape = false;
      } else if (ch === '\\') {
        escape = true;
      } else if (ch === '"') {
        inStr = false;
      }
      continue;
    }
    if (ch === '"') {
      inStr = true;
      out += ch;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      out += '\n';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++;
      i++;
      continue;
    }
    out += ch;
  }
  return out.replace(/,\s*([}\]])/g, '$1');
}

function isKazumiRule(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
  return Boolean(
    obj.name &&
      (obj.searchList ||
        obj.chapterRoads ||
        obj.searchApiConfig ||
        obj.chapterApiConfig ||
        (obj.baseURL && obj.searchURL))
  );
}

function isKazumiIndexEntry(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
  return Boolean(
    obj.name &&
      !obj.baseURL &&
      !obj.api &&
      !obj.apiUrl &&
      (obj.version !== undefined || obj.useNativePlayer !== undefined || obj.author !== undefined)
  );
}

function isAnimerNativeRule(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
  return Boolean(obj.id && obj.name && ['maccms', 'kazumi', 'html-rule', 'static'].includes(obj.type));
}

function isTvBoxOrZySite(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
  return Boolean((obj.name || obj.key) && (obj.api || obj.apiUrl));
}

function convertKazumiRule(raw) {
  const searchMode = String(raw.searchMode || (raw.searchApiConfig ? 'api' : 'xpath')).toLowerCase();
  const chapterMode = String(raw.chapterMode || (raw.chapterApiConfig ? 'api' : 'xpath')).toLowerCase();
  const id = slugifyId(raw.name, 'kz');
  const fileName = `${id}.source.json`;
  const rule = {
    id,
    name: String(raw.name).trim(),
    version: String(raw.version || '1.0'),
    type: 'kazumi',
    priority: 30,
    enabled: true,
    baseUrl: String(raw.baseURL || ''),
    description: `Kazumi 社区规则 (${searchMode.toUpperCase()}/${chapterMode.toUpperCase()})`,
    kazumi: raw,
  };
  return {
    id: rule.id,
    name: rule.name,
    fileName,
    formatBadge: searchMode === 'api' || chapterMode === 'api' ? 'Kazumi API' : 'Kazumi XPath',
    baseUrl: rule.baseUrl,
    rule,
  };
}

function convertTvBoxOrZySite(raw) {
  const name = String(raw.name || raw.key || '').trim();
  const api = String(raw.api || raw.apiUrl || '').trim();
  const typeNum = raw.type !== undefined ? Number(raw.type) : null;

  if (!isHttpUrl(api)) {
    return {
      skipped: true,
      name: name || api || '未命名',
      reason: '非 HTTP MacCMS 接口（如 TVBox JAR/JS 爬虫），暂不支持直接导入',
    };
  }

  // TVBox type 3 is JAR spider; skip if api doesn't look like a VOD endpoint
  if (typeNum === 3 && !/provide\/vod/i.test(api)) {
    return {
      skipped: true,
      name,
      reason: 'TVBox JAR 爬虫源 (type=3)，非标准 VOD API',
    };
  }

  const isXml = typeNum === 0 || /\/at\/xml/i.test(api) || /\.xml(?:$|\?)/i.test(api);
  let origin = '';
  try {
    origin = new URL(api).origin;
  } catch {
    origin = '';
  }

  const id = slugifyId(raw.key || name, 'vod');
  const fileName = `${id}.source.json`;
  const rule = {
    id,
    name,
    version: '1.0.0',
    type: 'maccms',
    maccmsFormat: isXml ? 'xml' : 'auto',
    priority: 40,
    enabled: raw.isActive !== false && raw.enabled !== false,
    baseUrl: origin,
    apiUrl: api,
    preferM3u8: true,
    description: isXml ? '导入自社区订阅 (MacCMS XML)' : '导入自社区订阅 (MacCMS JSON)',
    headers: sanitizeHeaderMap({
      ...(origin ? { Referer: `${origin}/` } : {}),
      ...(raw.headers || {}),
    }),
  };

  return {
    id: rule.id,
    name: rule.name,
    fileName,
    formatBadge: isXml ? 'MacCMS XML' : 'MacCMS JSON',
    baseUrl: api,
    rule,
  };
}

function convertAnimerRule(raw) {
  const id = String(raw.id).trim().replace(/[^a-zA-Z0-9_-]/g, '-');
  return {
    id,
    name: String(raw.name).trim(),
    fileName: `${id}.source.json`,
    formatBadge: `Animer (${raw.type})`,
    baseUrl: raw.baseUrl || raw.apiUrl || '',
    rule: { ...raw, id },
  };
}

async function fetchKazumiIndexRules(indexEntries, subscriptionUrl, ssrfOpts = {}) {
  const baseUrl = subscriptionUrl.slice(0, subscriptionUrl.lastIndexOf('/') + 1);
  const fetched = [];
  const skipped = [];

  // Limit concurrent fetches to 6 so we stay polite and fast
  const queue = [...indexEntries.slice(0, 40)];
  const workers = Array.from({ length: Math.min(6, queue.length) }, async () => {
    while (queue.length > 0) {
      const entry = queue.shift();
      const fileSlug = entry.file || `${entry.name}.json`;
      const targetUrl = new URL(encodeURIComponent(fileSlug).replace(/%2F/g, '/'), baseUrl).toString();
      try {
        await assertSafeUpstreamUrl(targetUrl, ssrfOpts);
        const resp = await fetchWithTimeout(targetUrl, {}, 8000);
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const obj = await resp.json();
        if (isKazumiRule(obj)) {
          fetched.push(convertKazumiRule(obj));
        } else {
          skipped.push({ name: entry.name, reason: '子规则文件结构无效' });
        }
      } catch (err) {
        skipped.push({ name: entry.name, reason: `拉取子规则失败: ${err.message}` });
      }
    }
  });
  await Promise.all(workers);
  return { fetched, skipped };
}

export function createRuleImporter(config, sourceManager) {
  async function parseAndPreview({ rawText = '', subscriptionUrl = '' }) {
    let sourceText = String(rawText || '').trim();
    let fetchedFromUrl = '';

    const ssrfOpts = { allowPrivate: Boolean(config?.allowPrivateUpstream) };

    if (!sourceText && subscriptionUrl) {
      const cleanUrl = String(subscriptionUrl).trim();
      if (!isHttpUrl(cleanUrl)) {
        throw new Error('订阅地址必须以 http:// 或 https:// 开头');
      }
      await assertSafeUpstreamUrl(cleanUrl, ssrfOpts);
      const resp = await fetchWithTimeout(cleanUrl, {}, 12000);
      if (!resp.ok) throw new Error(`获取订阅链接失败 (HTTP ${resp.status})`);
      sourceText = await resp.text();
      fetchedFromUrl = cleanUrl;
    }

    if (!sourceText) {
      throw new Error('请粘贴规则 JSON / Base64 内容，或填写订阅链接');
    }

    const maybeDecoded = tryDecodeKazumiBase64(sourceText);
    let parsed;
    try {
      parsed = JSON.parse(stripJsonComments(maybeDecoded));
    } catch (err) {
      throw new Error(`无法解析为有效 JSON（或 Kazumi Base64 分享串）：${err.message}`);
    }

    const existingIds = new Set(sourceManager.listSources().map((s) => s.id));
    const existingNames = new Set(sourceManager.listSources().map((s) => s.name));
    const items = [];
    const skipped = [];
    let detectedFormat = '未知格式';

    // Case 1: Single Kazumi rule
    if (isKazumiRule(parsed)) {
      detectedFormat = 'Kazumi 单条规则';
      items.push(convertKazumiRule(parsed));
    }
    // Case 2: Single Animer native rule
    else if (isAnimerNativeRule(parsed)) {
      detectedFormat = 'Animer 原生规则';
      items.push(convertAnimerRule(parsed));
    }
    // Case 3: TVBox / ZyPlayer object container ({ sites: [...] } | { sites: { data: [...] } } | { tbl_site: [...] })
    else if (
      parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      (Array.isArray(parsed.sites) || Array.isArray(parsed.sites?.data) || Array.isArray(parsed.tbl_site))
    ) {
      const rawList = Array.isArray(parsed.sites)
        ? parsed.sites
        : Array.isArray(parsed.sites?.data)
          ? parsed.sites.data
          : parsed.tbl_site;
      detectedFormat = Array.isArray(parsed.tbl_site) || Array.isArray(parsed.sites?.data)
        ? 'ZyPlayer 站点订阅'
        : 'TVBox / MacCMS 订阅';
      for (const entry of rawList) {
        const res = convertTvBoxOrZySite(entry);
        if (res.skipped) skipped.push({ name: res.name, reason: res.reason });
        else items.push(res);
      }
    }
    // Case 4: Single TVBox/ZyPlayer site object
    else if (isTvBoxOrZySite(parsed)) {
      detectedFormat = 'MacCMS / ZyPlayer 单条源';
      const res = convertTvBoxOrZySite(parsed);
      if (res.skipped) skipped.push({ name: res.name, reason: res.reason });
      else items.push(res);
    }
    // Case 5: Array of rules (Kazumi rules array, Kazumi index.json, ZyPlayer array, or Animer array)
    else if (Array.isArray(parsed)) {
      const kazumiIndexEntries = parsed.filter(isKazumiIndexEntry);
      if (kazumiIndexEntries.length > 0 && fetchedFromUrl) {
        detectedFormat = 'Kazumi 规则仓库索引 (index.json)';
        const { fetched, skipped: idxSkipped } = await fetchKazumiIndexRules(kazumiIndexEntries, fetchedFromUrl, ssrfOpts);
        items.push(...fetched);
        skipped.push(...idxSkipped);
      } else {
        let kzCount = 0;
        let macCount = 0;
        let animerCount = 0;
        for (const entry of parsed) {
          if (isKazumiRule(entry)) {
            items.push(convertKazumiRule(entry));
            kzCount++;
          } else if (isAnimerNativeRule(entry)) {
            items.push(convertAnimerRule(entry));
            animerCount++;
          } else if (isTvBoxOrZySite(entry)) {
            const res = convertTvBoxOrZySite(entry);
            if (res.skipped) skipped.push({ name: res.name, reason: res.reason });
            else {
              items.push(res);
              macCount++;
            }
          } else if (isKazumiIndexEntry(entry)) {
            skipped.push({
              name: entry.name,
              reason: '这是 Kazumi 仓库索引条目（不含规则本体），请使用「订阅链接导入」填入 index.json 的完整 URL',
            });
          } else {
            skipped.push({ name: entry?.name || '未知条目', reason: '无法识别的规则结构' });
          }
        }
        if (kzCount > 0 && macCount === 0) detectedFormat = 'Kazumi 规则合集';
        else if (macCount > 0 && kzCount === 0) detectedFormat = 'MacCMS / ZyPlayer 源列表';
        else if (animerCount > 0 && kzCount === 0 && macCount === 0) detectedFormat = 'Animer 规则合集';
        else detectedFormat = '混合社区规则列表';
      }
    } else {
      throw new Error('未能识别该 JSON 的规则格式（支持 Kazumi 规则/Base64/index.json、TVBox/ZyPlayer/MacCMS 订阅及 Animer 规则）');
    }

    // Deduplicate by ID and annotate overwrite status
    const seen = new Set();
    const uniqueItems = [];
    for (const it of items) {
      if (seen.has(it.id)) continue;
      seen.add(it.id);
      uniqueItems.push({
        ...it,
        exists: existingIds.has(it.id) || existingNames.has(it.name),
      });
    }

    return {
      detectedFormat,
      totalParsed: uniqueItems.length,
      items: uniqueItems,
      skipped,
    };
  }

  async function commitImport(items = [], { disableBuiltinDemo = true } = {}) {
    if (!Array.isArray(items) || items.length === 0) {
      throw new Error('未选择任何需要导入的规则');
    }

    fs.mkdirSync(config.userSourcesDir, { recursive: true });
    const imported = [];
    for (const item of items) {
      const rule = item.rule || item;
      if (!rule || !rule.id || !rule.name || !rule.type) continue;
      const safeFile = path
        .basename(item.fileName || `${rule.id}.source.json`)
        .replace(/[^a-zA-Z0-9._-]/g, '-');
      const finalFile = safeFile.endsWith('.source.json') ? safeFile : `${safeFile}.source.json`;
      const targetPath = path.join(config.userSourcesDir, finalFile);
      fs.writeFileSync(targetPath, JSON.stringify(rule, null, 2), 'utf8');
      imported.push({ id: rule.id, name: rule.name, fileName: finalFile });
    }

    if (disableBuiltinDemo && imported.length > 0) {
      sourceManager.setSourceEnabled('animer-builtin-demo', false);
    }

    const reloadResult = await sourceManager.reload();
    return {
      importedCount: imported.length,
      imported,
      disabledBuiltinDemo: Boolean(disableBuiltinDemo && imported.length > 0),
      reloadResult,
      sources: sourceManager.listSources(),
    };
  }

  return {
    parseAndPreview,
    commitImport,
  };
}
