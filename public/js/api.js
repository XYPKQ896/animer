/**
 * Frontend REST API client for the local Animer backend.
 * Includes in-memory TTL caching, in-flight request deduplication,
 * lightweight subject preview storage, and hover-intent prefetching.
 */
const responseCache = new Map(); // key -> { data, expiresAt }
const inflightRequests = new Map(); // key -> Promise
const subjectPreviews = new Map(); // animeId -> lightweight card metadata
const MAX_PREVIEW_ITEMS = 300;

function getApiToken() {
  if (typeof document === 'undefined') return '';
  return document.querySelector('meta[name="animer-token"]')?.getAttribute('content') || '';
}

async function request(url, options = {}) {
  const { headers: optHeaders, ...restOptions } = options;
  const token = getApiToken();
  const resp = await fetch(url, {
    ...restOptions,
    headers: {
      ...(restOptions.body && typeof restOptions.body === 'string' ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { 'X-Animer-Token': token } : {}),
      ...(optHeaders || {}),
    },
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw new Error(data.error || `HTTP ${resp.status}`);
  }
  return data;
}

function peekCache(key) {
  const entry = responseCache.get(key);
  if (!entry) return null;
  if (entry.expiresAt < Date.now()) {
    responseCache.delete(key);
    return null;
  }
  return entry.data;
}

function invalidateCache(prefix = '') {
  if (!prefix) {
    responseCache.clear();
    return;
  }
  for (const key of responseCache.keys()) {
    if (key.startsWith(prefix)) {
      responseCache.delete(key);
    }
  }
}

function cachedRequest(key, url, ttlMs, { force = false } = {}) {
  if (!force) {
    const hit = peekCache(key);
    if (hit !== null) return Promise.resolve(hit);
    if (inflightRequests.has(key)) return inflightRequests.get(key);
  }

  const promise = request(url)
    .then((data) => {
      // Avoid caching offline fallback responses for long so recovery is immediate
      const effectiveTtl = data?.offline ? Math.min(ttlMs, 15 * 1000) : ttlMs;
      responseCache.set(key, { data, expiresAt: Date.now() + effectiveTtl });
      return data;
    })
    .finally(() => {
      if (inflightRequests.get(key) === promise) {
        inflightRequests.delete(key);
      }
    });

  inflightRequests.set(key, promise);
  return promise;
}

function rememberSubjectPreview(item) {
  if (!item) return;
  const id = String(item.id ?? item.anime_id ?? '').trim();
  if (!id) return;
  const prev = subjectPreviews.get(id) || {};
  const merged = {
    id,
    title: item.title || prev.title || '',
    titleCn: item.titleCn || item.title_cn || prev.titleCn || item.title || prev.title || '',
    cover: item.cover || prev.cover || '',
    coverLarge: item.coverLarge || prev.coverLarge || item.cover || prev.cover || '',
    score: Number(item.score ?? prev.score ?? 0),
    rank: item.rank ?? prev.rank ?? null,
    airDate: item.airDate || item.air_date || prev.airDate || '',
    totalEpisodes: Number(item.totalEpisodes ?? item.total_eps ?? prev.totalEpisodes ?? 0),
    summary: item.summary || prev.summary || '',
    platform: item.platform || prev.platform || 'TV',
    tags: Array.isArray(item.tags) && item.tags.length ? item.tags : prev.tags || [],
  };
  subjectPreviews.delete(id);
  subjectPreviews.set(id, merged);
  while (subjectPreviews.size > MAX_PREVIEW_ITEMS) {
    subjectPreviews.delete(subjectPreviews.keys().next().value);
  }
}

function rememberSubjectPreviews(items = []) {
  if (!Array.isArray(items)) return;
  for (const item of items) rememberSubjectPreview(item);
}

function getSubjectPreview(id) {
  return subjectPreviews.get(String(id || '').trim()) || null;
}

function invalidateAfter(promise, prefixes = []) {
  return promise.then((res) => {
    for (const p of prefixes) invalidateCache(p);
    return res;
  });
}

export const api = {
  peek: peekCache,
  invalidate: invalidateCache,
  rememberSubjectPreview,
  rememberSubjectPreviews,
  getSubjectPreview,
  prefetchSubject(id) {
    const cleanId = String(id || '').trim();
    if (!cleanId) return;
    const key = `subject:${cleanId}`;
    if (peekCache(key) || inflightRequests.has(key)) return;
    api.getSubject(cleanId).catch(() => {});
  },

  health: () => request('/api/health'),

  // Bangumi Metadata
  getCalendar: (refresh = false) =>
    cachedRequest('calendar', `/api/bangumi/calendar${refresh ? '?refresh=1' : ''}`, 5 * 60 * 1000, { force: refresh }),
  searchBangumi: (q, sort = 'match', limit = 24) => {
    const cleanQ = String(q || '').trim();
    return cachedRequest(
      `bgmSearch:${sort}:${limit}:${cleanQ.toLowerCase()}`,
      `/api/bangumi/search?q=${encodeURIComponent(cleanQ)}&sort=${encodeURIComponent(sort)}&limit=${limit}`,
      5 * 60 * 1000
    );
  },
  discoverBangumi: (
    { preset = 'season', sort = '', year = '', season = '', tag = '', limit = 24, offset = 0 } = {},
    { force = false } = {}
  ) => {
    const qs = new URLSearchParams();
    if (preset) qs.set('preset', String(preset));
    if (sort) qs.set('sort', String(sort));
    if (year) qs.set('year', String(year));
    if (season) qs.set('season', String(season));
    if (tag) qs.set('tag', String(tag));
    qs.set('limit', String(limit));
    qs.set('offset', String(offset));
    const key = `bgmDiscover:${preset}:${sort}:${year}:${season}:${tag}:${limit}:${offset}`;
    return cachedRequest(key, `/api/bangumi/discover?${qs.toString()}`, 5 * 60 * 1000, { force });
  },
  getSubject: (id) => {
    const cleanId = String(id || '').trim();
    return cachedRequest(`subject:${cleanId}`, `/api/bangumi/subject/${encodeURIComponent(cleanId)}`, 10 * 60 * 1000);
  },
  testBangumi: () => request('/api/bangumi/test', { method: 'POST' }),

  // Plugin Sources
  listSources: () => cachedRequest('sources:list', '/api/sources', 60 * 1000),
  reloadSources: () =>
    invalidateAfter(request('/api/sources/reload', { method: 'POST' }), [
      'sources:',
      'sourceSearch:',
      'smartMatch:',
      'sourceDetail:',
      'stream:',
    ]),
  checkAllSourcesHealth: () =>
    invalidateAfter(request('/api/sources/health', { method: 'POST' }), ['sources:', 'smartMatch:']),
  checkSourceHealth: (id) =>
    invalidateAfter(request(`/api/sources/${encodeURIComponent(id)}/health`, { method: 'POST' }), ['sources:', 'smartMatch:']),
  getSourcePatrolStatus: () => request('/api/sources/patrol/status'),
  runSourcePatrol: (opts = {}) =>
    invalidateAfter(
      request('/api/sources/patrol', { method: 'POST', body: JSON.stringify(opts) }),
      ['sources:', 'smartMatch:']
    ),
  disableFailingSources: (minFailures = 1) =>
    invalidateAfter(
      request('/api/sources/disable-failing', { method: 'POST', body: JSON.stringify({ minFailures }) }),
      ['sources:', 'smartMatch:']
    ),
  reportSourceFailure: (sourceId, reason = '') =>
    request(`/api/sources/${encodeURIComponent(sourceId)}/report-failure`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    }).catch(() => null),
  updateSource: (id, patch) =>
    invalidateAfter(
      request(`/api/sources/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(patch) }),
      ['sources:', 'sourceSearch:', 'smartMatch:', 'sourceDetail:', 'stream:']
    ),
  reorderSources: (orderedIds) =>
    invalidateAfter(
      request('/api/sources/reorder', { method: 'POST', body: JSON.stringify({ orderedIds }) }),
      ['sources:', 'sourceSearch:', 'smartMatch:']
    ),
  getSourceCode: (id) => request(`/api/sources/${encodeURIComponent(id)}/code`),
  saveCustomSource: (fileName, content, { confirmScriptRisk = false } = {}) =>
    invalidateAfter(
      request('/api/sources/custom', {
        method: 'POST',
        body: JSON.stringify({ fileName, content, confirmScriptRisk: Boolean(confirmScriptRisk) }),
      }),
      ['sources:', 'sourceSearch:', 'smartMatch:', 'sourceDetail:', 'stream:']
    ),
  previewRuleImport: ({ rawText = '', subscriptionUrl = '' }) =>
    request('/api/sources/import/preview', {
      method: 'POST',
      body: JSON.stringify({ rawText, subscriptionUrl }),
    }),
  commitRuleImport: (items, disableBuiltinDemo = true) =>
    invalidateAfter(
      request('/api/sources/import/commit', {
        method: 'POST',
        body: JSON.stringify({ items, disableBuiltinDemo }),
      }),
      ['sources:', 'sourceSearch:', 'smartMatch:', 'sourceDetail:', 'stream:']
    ),
  registerProxyStream: ({ url, headers = {}, type = 'auto' }) =>
    request('/api/proxy/register', {
      method: 'POST',
      body: JSON.stringify({ url, headers, type }),
    }),
  prewarmStream: (tokenOrProxyPath) => {
    const val = String(tokenOrProxyPath || '').trim();
    if (!val) return Promise.resolve({ ok: false, warming: false });
    const body = val.startsWith('/') ? { proxyPath: val } : { token: val };
    return request('/api/proxy/prewarm', {
      method: 'POST',
      body: JSON.stringify(body),
    }).catch(() => ({ ok: false, warming: false }));
  },
  deleteSource: (id) =>
    invalidateAfter(request(`/api/sources/${encodeURIComponent(id)}`, { method: 'DELETE' }), [
      'sources:',
      'sourceSearch:',
      'smartMatch:',
      'sourceDetail:',
      'stream:',
    ]),
  openSourcesDir: (scope = 'user') =>
    request('/api/sources/open-dir', { method: 'POST', body: JSON.stringify({ scope }) }),
  smartMatchSources: (payload = {}, { force = false } = {}) => {
    const body = {
      animeId: String(payload.animeId || '').trim(),
      titleCn: String(payload.titleCn || '').trim(),
      title: String(payload.title || '').trim(),
      aliases: Array.isArray(payload.aliases) ? payload.aliases : [],
      airDate: String(payload.airDate || '').trim(),
      keyword: String(payload.keyword || '').trim(),
      sourceIds: Array.isArray(payload.sourceIds) ? payload.sourceIds : null,
      autoFallback: payload.autoFallback !== false,
    };
    const key = `smartMatch:${body.animeId}|${body.keyword.toLowerCase()}|${body.titleCn.toLowerCase()}|${body.title.toLowerCase()}|${body.aliases.join(',').toLowerCase()}|${body.autoFallback ? 1 : 0}`;
    if (!force) {
      const hit = peekCache(key);
      if (hit !== null) return Promise.resolve(hit);
      if (inflightRequests.has(key)) return inflightRequests.get(key);
    }
    const promise = request('/api/sources/smart-match', {
      method: 'POST',
      body: JSON.stringify(body),
    })
      .then((data) => {
        responseCache.set(key, { data, expiresAt: Date.now() + 90 * 1000 });
        return data;
      })
      .finally(() => {
        if (inflightRequests.get(key) === promise) {
          inflightRequests.delete(key);
        }
      });
    inflightRequests.set(key, promise);
    return promise;
  },
  getSourceBinding: (animeId) =>
    cachedRequest(`sourceBinding:${animeId}`, `/api/sources/binding/${encodeURIComponent(animeId)}`, 60 * 1000),
  saveSourceBinding: (payload) =>
    invalidateAfter(
      request('/api/sources/binding', { method: 'POST', body: JSON.stringify(payload) }),
      ['smartMatch:', 'sourceBinding:']
    ),
  deleteSourceBinding: (animeId) =>
    invalidateAfter(
      request(`/api/sources/binding/${encodeURIComponent(animeId)}`, { method: 'DELETE' }),
      ['smartMatch:', 'sourceBinding:']
    ),
  searchSources: (q, ids = null) => {
    const cleanQ = String(q || '').trim();
    const qs = new URLSearchParams({ q: cleanQ });
    if (ids && ids.length) qs.set('ids', ids.join(','));
    const idsKey = ids && ids.length ? ids.join(',') : 'all';
    return cachedRequest(
      `sourceSearch:${idsKey}:${cleanQ.toLowerCase()}`,
      `/api/sources/search?${qs.toString()}`,
      2 * 60 * 1000
    );
  },
  searchSingleSource: (sourceId, q) =>
    request(`/api/sources/${encodeURIComponent(sourceId)}/search?q=${encodeURIComponent(q)}`),
  getSourceDetail: (sourceId, itemId) =>
    cachedRequest(
      `sourceDetail:${sourceId}:${itemId}`,
      `/api/sources/${encodeURIComponent(sourceId)}/detail?id=${encodeURIComponent(itemId)}`,
      5 * 60 * 1000
    ),
  resolveStream: (sourceId, episodeUrl) => {
    const cleanSourceId = String(sourceId || '').trim();
    const cleanUrl = String(episodeUrl || '').trim();
    const key = `stream:${cleanSourceId}:${cleanUrl}`;
    const hit = peekCache(key);
    if (hit !== null) return Promise.resolve(hit);
    if (inflightRequests.has(key)) return inflightRequests.get(key);

    const promise = request(`/api/sources/${encodeURIComponent(cleanSourceId)}/resolve`, {
      method: 'POST',
      body: JSON.stringify({ episodeUrl: cleanUrl }),
    })
      .then((data) => {
        if (data && !data.needsWebviewSniff && data.proxyPath) {
          responseCache.set(key, { data, expiresAt: Date.now() + 4 * 60 * 1000 });
        }
        return data;
      })
      .finally(() => {
        if (inflightRequests.get(key) === promise) {
          inflightRequests.delete(key);
        }
      });

    inflightRequests.set(key, promise);
    return promise;
  },
  prefetchEpisodeStream: (sourceId, episodeUrl, { prewarmHls = false } = {}) => {
    if (!sourceId || !episodeUrl) return;
    api
      .resolveStream(sourceId, episodeUrl)
      .then((resolved) => {
        if (prewarmHls && resolved && !resolved.needsWebviewSniff && resolved.type === 'hls') {
          api.prewarmStream(resolved.token || resolved.proxyPath);
        }
      })
      .catch(() => {});
  },

  // Danmaku
  matchDanmaku: ({ animeId, title, titleCn, episode, demo = false }) => {
    const qs = new URLSearchParams({
      animeId: String(animeId || ''),
      title: String(title || ''),
      titleCn: String(titleCn || ''),
      episode: String(episode || 1),
      demo: demo ? '1' : '0',
    });
    return request(`/api/danmaku/match?${qs.toString()}`);
  },
  searchDanmaku: (q, episode = '') =>
    request(`/api/danmaku/search?q=${encodeURIComponent(q)}&episode=${encodeURIComponent(episode)}`),
  getDanmakuAnimeEpisodes: (remoteAnimeId, provider = 'dandanplay') =>
    request(`/api/danmaku/anime/${encodeURIComponent(remoteAnimeId)}?provider=${encodeURIComponent(provider)}`),
  getDanmakuComments: (episodeId, provider = 'dandanplay') =>
    request(`/api/danmaku/comments/${encodeURIComponent(episodeId)}?provider=${encodeURIComponent(provider)}`),
  loadDanmakuFromBilibili: (input, episodeNumber = 1) =>
    request('/api/danmaku/from-bilibili', {
      method: 'POST',
      body: JSON.stringify({ input, episodeNumber }),
    }),
  bindDanmaku: (payload) =>
    request('/api/danmaku/bind', { method: 'POST', body: JSON.stringify(payload) }),
  bindDanmakuSeries: (payload) =>
    request('/api/danmaku/bind-series', { method: 'POST', body: JSON.stringify(payload) }),
  clearDanmakuSeriesBinding: (animeId) =>
    request(`/api/danmaku/bind-series/${encodeURIComponent(animeId)}`, { method: 'DELETE' }),
  parseXmlDanmaku: async (xmlText) => {
    const token = getApiToken();
    const resp = await fetch('/api/danmaku/parse-xml', {
      method: 'POST',
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        ...(token ? { 'X-Animer-Token': token } : {}),
      },
      body: xmlText,
    });
    const data = await resp.json();
    if (!resp.ok) throw new Error(data.error || 'XML 解析失败');
    return data;
  },
  testDanmaku: () => request('/api/danmaku/test', { method: 'POST' }),

  // Bangumi Two-Way Account Sync
  getBangumiMe: (refresh = false) => request(`/api/bangumi/me?refresh=${refresh ? '1' : '0'}`),
  syncBangumi: (direction = 'both') =>
    invalidateAfter(
      request('/api/bangumi/sync', { method: 'POST', body: JSON.stringify({ direction }) }),
      ['favorites:', 'history:', 'settings', 'stats:']
    ),
  syncBangumiEpisode: (animeId, episodeNumber) =>
    request('/api/bangumi/sync/episode', {
      method: 'POST',
      body: JSON.stringify({ animeId, episodeNumber }),
    }),

  // Watch Statistics (Anime Wrapped)
  getStats: (range = 'year', enrich = false) =>
    enrich
      ? invalidateAfter(request(`/api/stats?range=${encodeURIComponent(range)}&enrich=1`), ['stats:'])
      : cachedRequest(`stats:${range}`, `/api/stats?range=${encodeURIComponent(range)}`, 20 * 1000),

  // macOS Keychain & iCloud Drive Sync
  getKeychainStatus: () => request('/api/security/keychain'),
  setKeychainEnabled: (enabled) =>
    invalidateAfter(
      request('/api/security/keychain', { method: 'POST', body: JSON.stringify({ enabled: Boolean(enabled) }) }),
      ['settings']
    ),
  getICloudStatus: () => request('/api/icloud/status'),
  backupToICloud: () =>
    invalidateAfter(request('/api/icloud/backup', { method: 'POST' }), ['settings']),
  restoreFromICloud: (payload = {}) =>
    invalidateAfter(
      request('/api/icloud/restore', { method: 'POST', body: JSON.stringify(payload) }),
      ['']
    ),
  openICloudDir: () => request('/api/icloud/open-dir', { method: 'POST' }),

  // External Players (IINA / mpv)
  getExternalPlayers: () => cachedRequest('extPlayers', '/api/external-players', 5 * 60 * 1000),
  launchExternalPlayer: (payload) =>
    request('/api/external-players/launch', { method: 'POST', body: JSON.stringify(payload) }),

  // Favorites
  listFavorites: (status = 'all') =>
    cachedRequest(`favorites:${status}`, `/api/favorites?status=${encodeURIComponent(status)}`, 60 * 1000),
  upsertFavorite: (item) =>
    invalidateAfter(request('/api/favorites', { method: 'POST', body: JSON.stringify(item) }), ['favorites:', 'stats:']),
  deleteFavorite: (animeId) =>
    invalidateAfter(request(`/api/favorites/${encodeURIComponent(animeId)}`, { method: 'DELETE' }), ['favorites:', 'stats:']),

  // History & Resume Playback
  listHistory: (limit = 60, latestPerAnime = false) =>
    cachedRequest(
      `history:list:${limit}:${latestPerAnime ? 1 : 0}`,
      `/api/history?limit=${limit}&latestPerAnime=${latestPerAnime ? '1' : '0'}`,
      30 * 1000
    ),
  getAnimeHistory: (animeId) =>
    cachedRequest(`history:anime:${animeId}`, `/api/history/${encodeURIComponent(animeId)}`, 30 * 1000),
  saveProgress: (entry) =>
    invalidateAfter(request('/api/history/progress', { method: 'POST', body: JSON.stringify(entry) }), ['history:', 'stats:']),
  saveProgressBeacon: (entry) => {
    invalidateCache('history:');
    invalidateCache('stats:');
    const token = getApiToken();
    const payload = JSON.stringify(entry);
    try {
      fetch('/api/history/progress', {
        method: 'POST',
        keepalive: true,
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { 'X-Animer-Token': token } : {}),
        },
        body: payload,
      }).catch(() => {});
    } catch {
      try {
        const blob = new Blob([payload], { type: 'application/json' });
        const target = token
          ? `/api/history/progress?token=${encodeURIComponent(token)}`
          : '/api/history/progress';
        navigator.sendBeacon(target, blob);
      } catch {
        // ignore unload error
      }
    }
  },
  deleteHistory: (animeId, episode = null) =>
    invalidateAfter(
      request(
        `/api/history/${encodeURIComponent(animeId)}${episode !== null ? `?episode=${encodeURIComponent(episode)}` : ''}`,
        { method: 'DELETE' }
      ),
      ['history:', 'stats:']
    ),
  clearHistory: () => invalidateAfter(request('/api/history', { method: 'DELETE' }), ['history:', 'stats:']),

  // Per-Anime OP/ED Skip Markers
  getAnimeSkipMarkers: (animeId) =>
    cachedRequest(`skipMarkers:${animeId}`, `/api/anime/${encodeURIComponent(animeId)}/skip-markers`, 60 * 1000),
  saveAnimeSkipMarkers: (animeId, payload) =>
    invalidateAfter(
      request(`/api/anime/${encodeURIComponent(animeId)}/skip-markers`, {
        method: 'PUT',
        body: JSON.stringify(payload),
      }),
      [`skipMarkers:${animeId}`]
    ),
  deleteAnimeSkipMarkers: (animeId) =>
    invalidateAfter(
      request(`/api/anime/${encodeURIComponent(animeId)}/skip-markers`, { method: 'DELETE' }),
      [`skipMarkers:${animeId}`]
    ),

  // Offline Episode Cache
  listOfflineEpisodes: (animeId = '') =>
    request(`/api/offline${animeId ? `?animeId=${encodeURIComponent(animeId)}` : ''}`),
  startOfflineDownload: (payload) =>
    request('/api/offline/download', { method: 'POST', body: JSON.stringify(payload) }),
  cancelOfflineDownload: (cacheId) =>
    request(`/api/offline/${encodeURIComponent(cacheId)}/cancel`, { method: 'POST' }),
  getOfflineDanmaku: (cacheId) =>
    request(`/api/offline/${encodeURIComponent(cacheId)}/danmaku`),
  deleteOfflineEpisode: (cacheId) =>
    request(`/api/offline/${encodeURIComponent(cacheId)}`, { method: 'DELETE' }),

  // Episode Update Watcher & Native Notifications
  getEpisodeUpdates: (consume = false) =>
    request(`/api/updates/episodes${consume ? '?consume=1' : ''}`),
  checkEpisodeUpdates: (opts = {}) =>
    request('/api/updates/episodes/check', { method: 'POST', body: JSON.stringify(opts) }),
  markEpisodeUpdateSeen: (animeId, episode = null) =>
    request(`/api/updates/episodes/${encodeURIComponent(animeId)}/seen`, {
      method: 'POST',
      body: JSON.stringify(episode !== null ? { episode } : {}),
    }).catch(() => null),
  getTestEpisodeNotification: () =>
    request('/api/updates/episodes/test', { method: 'POST' }),

  // Screenshot Local Disk Save
  saveScreenshotPng: async (blob, fileName = 'animer-screenshot.png') => {
    const token = getApiToken();
    const resp = await fetch('/api/screenshots/save', {
      method: 'POST',
      headers: {
        'Content-Type': 'image/png',
        'X-Filename': encodeURIComponent(fileName),
        ...(token ? { 'X-Animer-Token': token } : {}),
      },
      body: blob,
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
    return data;
  },
  openScreenshotsDir: () =>
    request('/api/screenshots/open-dir', { method: 'POST' }),

  // Settings & Data Management
  getSettings: () => cachedRequest('settings', '/api/settings', 60 * 1000),
  updateSettings: (patch) =>
    invalidateAfter(request('/api/settings', { method: 'PATCH', body: JSON.stringify(patch) }), [
      'settings',
      'extPlayers',
      'sources:',
    ]),
  clearCache: (prefix = '') =>
    invalidateAfter(request('/api/cache/clear', { method: 'POST', body: JSON.stringify({ prefix }) }), ['']),
  exportData: () => request('/api/data/export'),
  importData: (bundle) =>
    invalidateAfter(request('/api/data/import', { method: 'POST', body: JSON.stringify(bundle) }), ['']),

  // Diagnostics & Persistent Logs
  getDiagnostics: (lines = 160) => request(`/api/diagnostics?lines=${encodeURIComponent(lines)}`),
  openLogsDir: () => request('/api/diagnostics/open-logs', { method: 'POST' }),
  clearLogs: () => request('/api/diagnostics/clear-logs', { method: 'POST' }),

  // In-App Self-Updater
  getUpdateStatus: () => cachedRequest('updateStatus', '/api/update/status', 15 * 1000),
  checkUpdate: (opts = {}) =>
    invalidateAfter(request('/api/update/check', { method: 'POST', body: JSON.stringify(opts) }), ['updateStatus']),
  downloadUpdate: (opts = {}) =>
    invalidateAfter(request('/api/update/download', { method: 'POST', body: JSON.stringify(opts) }), ['updateStatus']),
  uploadUpdatePackage: async (file) => {
    const token = getApiToken();
    const resp = await fetch('/api/update/upload', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-Filename': encodeURIComponent(file.name || 'animer-update.zip'),
        ...(token ? { 'X-Animer-Token': token } : {}),
      },
      body: file,
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
    invalidateCache('updateStatus');
    return data;
  },
  applyUpdate: (opts = {}) =>
    invalidateAfter(request('/api/update/apply', { method: 'POST', body: JSON.stringify(opts) }), ['updateStatus']),
};

export function escapeHtml(str = '') {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function formatTime(seconds) {
  const s = Math.max(0, Math.floor(Number(seconds || 0)));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
  }
  return `${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
}

export function formatRelativeTime(ts) {
  if (!ts) return '从未';
  const diff = Math.max(0, Date.now() - Number(ts));
  const min = Math.floor(diff / 60000);
  if (min < 1) return '刚刚';
  if (min < 60) return `${min} 分钟前`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr} 小时前`;
  const day = Math.floor(hr / 24);
  if (day < 30) return `${day} 天前`;
  return new Date(ts).toLocaleDateString('zh-CN');
}

export function formatBytes(bytes) {
  const n = Math.max(0, Number(bytes || 0));
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}
