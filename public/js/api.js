/**
 * Frontend REST API client for the local Animer backend.
 */
async function request(url, options = {}) {
  const resp = await fetch(url, {
    headers: {
      ...(options.body && typeof options.body === 'string' ? { 'Content-Type': 'application/json' } : {}),
      ...(options.headers || {}),
    },
    ...options,
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw new Error(data.error || `HTTP ${resp.status}`);
  }
  return data;
}

export const api = {
  health: () => request('/api/health'),

  // Bangumi Metadata
  getCalendar: (refresh = false) => request(`/api/bangumi/calendar${refresh ? '?refresh=1' : ''}`),
  searchBangumi: (q, sort = 'match', limit = 24) =>
    request(`/api/bangumi/search?q=${encodeURIComponent(q)}&sort=${encodeURIComponent(sort)}&limit=${limit}`),
  getSubject: (id) => request(`/api/bangumi/subject/${encodeURIComponent(id)}`),
  testBangumi: () => request('/api/bangumi/test', { method: 'POST' }),

  // Plugin Sources
  listSources: () => request('/api/sources'),
  reloadSources: () => request('/api/sources/reload', { method: 'POST' }),
  checkAllSourcesHealth: () => request('/api/sources/health', { method: 'POST' }),
  checkSourceHealth: (id) => request(`/api/sources/${encodeURIComponent(id)}/health`, { method: 'POST' }),
  updateSource: (id, patch) =>
    request(`/api/sources/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(patch) }),
  getSourceCode: (id) => request(`/api/sources/${encodeURIComponent(id)}/code`),
  saveCustomSource: (fileName, content) =>
    request('/api/sources/custom', { method: 'POST', body: JSON.stringify({ fileName, content }) }),
  previewRuleImport: ({ rawText = '', subscriptionUrl = '' }) =>
    request('/api/sources/import/preview', {
      method: 'POST',
      body: JSON.stringify({ rawText, subscriptionUrl }),
    }),
  commitRuleImport: (items, disableBuiltinDemo = true) =>
    request('/api/sources/import/commit', {
      method: 'POST',
      body: JSON.stringify({ items, disableBuiltinDemo }),
    }),
  registerProxyStream: ({ url, headers = {}, type = 'auto' }) =>
    request('/api/proxy/register', {
      method: 'POST',
      body: JSON.stringify({ url, headers, type }),
    }),
  deleteSource: (id) => request(`/api/sources/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  openSourcesDir: (scope = 'user') =>
    request('/api/sources/open-dir', { method: 'POST', body: JSON.stringify({ scope }) }),
  searchSources: (q, ids = null) => {
    const qs = new URLSearchParams({ q });
    if (ids && ids.length) qs.set('ids', ids.join(','));
    return request(`/api/sources/search?${qs.toString()}`);
  },
  searchSingleSource: (sourceId, q) =>
    request(`/api/sources/${encodeURIComponent(sourceId)}/search?q=${encodeURIComponent(q)}`),
  getSourceDetail: (sourceId, itemId) =>
    request(`/api/sources/${encodeURIComponent(sourceId)}/detail?id=${encodeURIComponent(itemId)}`),
  resolveStream: (sourceId, episodeUrl) =>
    request(`/api/sources/${encodeURIComponent(sourceId)}/resolve`, {
      method: 'POST',
      body: JSON.stringify({ episodeUrl }),
    }),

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
    const resp = await fetch('/api/danmaku/parse-xml', {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      body: xmlText,
    });
    const data = await resp.json();
    if (!resp.ok) throw new Error(data.error || 'XML 解析失败');
    return data;
  },
  testDanmaku: () => request('/api/danmaku/test', { method: 'POST' }),

  // External Players (IINA / mpv)
  getExternalPlayers: () => request('/api/external-players'),
  launchExternalPlayer: (payload) =>
    request('/api/external-players/launch', { method: 'POST', body: JSON.stringify(payload) }),

  // Favorites
  listFavorites: (status = 'all') => request(`/api/favorites?status=${encodeURIComponent(status)}`),
  upsertFavorite: (item) => request('/api/favorites', { method: 'POST', body: JSON.stringify(item) }),
  deleteFavorite: (animeId) => request(`/api/favorites/${encodeURIComponent(animeId)}`, { method: 'DELETE' }),

  // History & Resume Playback
  listHistory: (limit = 60, latestPerAnime = false) =>
    request(`/api/history?limit=${limit}&latestPerAnime=${latestPerAnime ? '1' : '0'}`),
  getAnimeHistory: (animeId) => request(`/api/history/${encodeURIComponent(animeId)}`),
  saveProgress: (entry) => request('/api/history/progress', { method: 'POST', body: JSON.stringify(entry) }),
  saveProgressBeacon: (entry) => {
    try {
      const blob = new Blob([JSON.stringify(entry)], { type: 'application/json' });
      navigator.sendBeacon('/api/history/progress', blob);
    } catch {
      // ignore unload error
    }
  },
  deleteHistory: (animeId, episode = null) =>
    request(
      `/api/history/${encodeURIComponent(animeId)}${episode !== null ? `?episode=${encodeURIComponent(episode)}` : ''}`,
      { method: 'DELETE' }
    ),
  clearHistory: () => request('/api/history', { method: 'DELETE' }),

  // Settings & Data Management
  getSettings: () => request('/api/settings'),
  updateSettings: (patch) => request('/api/settings', { method: 'PATCH', body: JSON.stringify(patch) }),
  clearCache: (prefix = '') => request('/api/cache/clear', { method: 'POST', body: JSON.stringify({ prefix }) }),
  exportData: () => request('/api/data/export'),
  importData: (bundle) => request('/api/data/import', { method: 'POST', body: JSON.stringify(bundle) }),

  // In-App Self-Updater
  getUpdateStatus: () => request('/api/update/status'),
  checkUpdate: (opts = {}) => request('/api/update/check', { method: 'POST', body: JSON.stringify(opts) }),
  downloadUpdate: (opts = {}) => request('/api/update/download', { method: 'POST', body: JSON.stringify(opts) }),
  uploadUpdatePackage: async (file) => {
    const resp = await fetch('/api/update/upload', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-Filename': encodeURIComponent(file.name || 'animer-update.zip'),
      },
      body: file,
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
    return data;
  },
  applyUpdate: (opts = {}) => request('/api/update/apply', { method: 'POST', body: JSON.stringify(opts) }),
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
