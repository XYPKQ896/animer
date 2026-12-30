import { api, escapeHtml, formatTime } from '../api.js';
import { icon } from '../components/icons.js';
import { applyStagger, enhanceImageFade } from '../components/motion.js';
import { showToast } from '../components/toast.js';

const FAV_OPTIONS = [
  { value: '', label: '未追番' },
  { value: 'watching', label: '在看' },
  { value: 'plan', label: '想看' },
  { value: 'completed', label: '看过' },
  { value: 'dropped', label: '搁置' },
];

export async function renderDetailView(container, app, params = {}) {
  const animeId = String(params.id || '');
  if (!animeId) {
    app.navigate('schedule');
    return;
  }

  container.innerHTML = `
    <div class="detail-hero-wrap">
      <div class="detail-hero">
        <div class="detail-skeleton-cover"></div>
        <div class="detail-skeleton-lines">
          <div class="skeleton-line lg"></div>
          <div class="skeleton-line md"></div>
          <div class="skeleton-line full" style="margin-top:10px"></div>
          <div class="skeleton-line full"></div>
          <div class="skeleton-line short"></div>
        </div>
      </div>
    </div>
    <div class="detail-body">
      <div class="skeleton-panel"></div>
      <div class="skeleton-panel"></div>
    </div>
  `;

  let detail;
  let favRecord = null;
  let historyItems = [];
  let sourceMatches = [];
  let selectedSourceIdx = 0;
  let selectedCandidateIdx = 0;
  let selectedRouteIdx = 0;
  let loadedDetailCache = new Map();

  try {
    const [subDetail, favRes, histRes] = await Promise.all([
      api.getSubject(animeId),
      api.listFavorites('all'),
      api.getAnimeHistory(animeId),
    ]);
    detail = subDetail;
    favRecord = (favRes.items || []).find((f) => String(f.anime_id) === animeId) || null;
    historyItems = histRes.items || [];
  } catch (err) {
    container.innerHTML = `
      <div class="page-container">
        <div class="empty-state">
          <div class="empty-state-title">番剧详情加载失败</div>
          <div>${escapeHtml(err.message)}</div>
        </div>
      </div>
    `;
    return;
  }

  const displayTitle = detail.titleCn || detail.title || `番剧 #${animeId}`;
  app.setTopbarTitle(displayTitle);

  const progressByEp = new Map();
  let latestProgress = null;
  for (const h of historyItems) {
    progressByEp.set(Number(h.episode_number), h);
    if (!latestProgress || h.updated_at > latestProgress.updated_at) {
      latestProgress = h;
    }
  }

  const coverUrl = detail.cover || '/demo-upstream/posters/frieren.svg';

  container.innerHTML = `
    <section class="detail-hero-wrap">
      <div class="detail-backdrop" style="background-image:url('${escapeHtml(coverUrl)}')"></div>
      <div class="detail-backdrop-fade"></div>
      <div class="detail-hero">
        <img class="detail-cover" src="${escapeHtml(coverUrl)}" alt="${escapeHtml(displayTitle)}" />
        <div class="detail-info">
          <h1>${escapeHtml(displayTitle)}</h1>
          ${detail.title && detail.title !== displayTitle ? `<div class="detail-orig-title">${escapeHtml(detail.title)}</div>` : ''}

          <div class="detail-metrics">
            ${detail.score > 0 ? `<span class="metric-score">${icon('star')} ${Number(detail.score).toFixed(1)}</span>` : ''}
            ${detail.rank ? `<span class="tag tabular">Bangumi #${detail.rank}</span>` : ''}
            ${detail.platform ? `<span class="tag">${escapeHtml(detail.platform)}</span>` : ''}
            ${detail.airDate ? `<span class="tabular">首播 ${escapeHtml(detail.airDate)}</span>` : ''}
            ${detail.totalEpisodes ? `<span class="tabular">共 ${detail.totalEpisodes} 话</span>` : ''}
          </div>

          ${
            detail.tags?.length
              ? `<div class="detail-tags">${detail.tags.map((t) => `<span class="tag">${escapeHtml(t)}</span>`).join('')}</div>`
              : ''
          }

          <p class="detail-summary selectable">${escapeHtml(detail.summary || '暂无简介')}</p>

          <div class="detail-actions">
            <button class="btn btn-primary" id="detail-play-primary">
              ${icon('play')} ${latestProgress ? `继续播放 第 ${latestProgress.episode_number} 话 (${formatTime(latestProgress.position_sec)})` : '立即播放 第 1 话'}
            </button>

            <select id="detail-fav-select" class="select" aria-label="追番状态">
              ${FAV_OPTIONS.map(
                (opt) =>
                  `<option value="${opt.value}" ${(favRecord?.status || '') === opt.value ? 'selected' : ''}>${opt.value ? '★ ' + opt.label : '+ 追番收藏'}</option>`
              ).join('')}
            </select>

            ${
              detail.bgmUrl
                ? `<a class="btn" href="${escapeHtml(detail.bgmUrl)}" target="_blank" rel="noreferrer">${icon('external')} Bangumi</a>`
                : ''
            }
          </div>
        </div>
      </div>
    </section>

    <div class="detail-body">
      <div style="display:flex;flex-direction:column;gap:20px;min-width:0">
        <!-- Decoupled Plugin Source Matching Card -->
        <section class="panel-card">
          <div class="panel-header">
            <h2 class="panel-title">播放源匹配</h2>
            <form id="source-match-form" style="display:flex;gap:6px;align-items:center">
              <input type="text" id="source-match-keyword" class="input" style="width:210px;height:30px;font-size:12.5px" value="${escapeHtml(displayTitle)}" placeholder="自定义源搜索词…" />
              <button type="submit" class="btn btn-sm">${icon('search')} 重新匹配</button>
            </form>
          </div>
          <div id="source-match-body">
            <div style="padding:20px 0;color:var(--text-secondary);font-size:13px">正在并行检索已启用的动漫源…</div>
          </div>
        </section>

        <!-- Official Bangumi Episode Guide -->
        ${
          detail.episodes?.length
            ? `<section class="panel-card">
                 <div class="panel-header">
                   <h2 class="panel-title">Bangumi 官方分集目录</h2>
                   <span style="font-size:12px;color:var(--text-tertiary)">${detail.episodes.length} 集</span>
                 </div>
                 <div class="bgm-ep-list">
                   ${detail.episodes
                     .filter((e) => e.type === 0)
                     .map(
                       (ep) => `
                       <div class="bgm-ep-row">
                         <span class="bgm-ep-num">EP ${ep.sort}</span>
                         <span class="bgm-ep-name">${escapeHtml(ep.nameCn || ep.name || `第 ${ep.sort} 话`)}</span>
                         <span class="bgm-ep-date">${escapeHtml(ep.airdate || ep.duration || '')}</span>
                       </div>`
                     )
                     .join('')}
                 </div>
               </section>`
            : ''
        }
      </div>

      <!-- Right Sidebar: Staff / Infobox -->
      <aside class="panel-card">
        <div class="panel-header">
          <h2 class="panel-title">作品信息</h2>
        </div>
        ${
          detail.infobox?.length
            ? `<div class="infobox-list">
                 ${detail.infobox
                   .map(
                     (row) => `
                     <div class="infobox-row">
                       <span class="infobox-key">${escapeHtml(row.key)}</span>
                       <span class="infobox-val selectable">${escapeHtml(row.value)}</span>
                     </div>`
                   )
                   .join('')}
               </div>`
            : `<div style="color:var(--text-tertiary);font-size:13px">暂无详细制作信息</div>`
        }
      </aside>
    </div>
  `;

  // Favorite selector handler
  enhanceImageFade(container, '.detail-cover');
  const favSelect = container.querySelector('#detail-fav-select');
  favSelect.addEventListener('change', async () => {
    const val = favSelect.value;
    try {
      if (!val) {
        await api.deleteFavorite(animeId);
        showToast('已移出追番列表');
      } else {
        await api.upsertFavorite({
          anime_id: animeId,
          title: detail.title,
          title_cn: detail.titleCn,
          cover: detail.cover,
          score: detail.score,
          total_eps: detail.totalEpisodes,
          air_date: detail.airDate,
          status: val,
        });
        const label = FAV_OPTIONS.find((x) => x.value === val)?.label || val;
        showToast(`已标记为「${label}」`);
      }
    } catch (err) {
      showToast(`收藏操作失败：${err.message}`);
    }
  });

  async function ensureCandidateRoutes(sourceResult, candidate) {
    if (!candidate) return [];
    if (Array.isArray(candidate.routes) && candidate.routes.length > 0) {
      return candidate.routes;
    }
    const key = `${sourceResult.sourceId}::${candidate.id}`;
    if (loadedDetailCache.has(key)) return loadedDetailCache.get(key);
    const full = await api.getSourceDetail(sourceResult.sourceId, candidate.id);
    const routes = full.routes || [];
    loadedDetailCache.set(key, routes);
    return routes;
  }

  function launchPlayer(sourceId, sourceName, routes, routeIdx, epObj) {
    app.state.activePlaySession = {
      anime: detail,
      sourceId,
      sourceName,
      routes,
      routeIndex: routeIdx,
      episode: epObj,
      allSourceMatches: sourceMatches,
    };
    app.navigate('player', {
      id: animeId,
      ep: epObj.number,
      sourceId,
      routeName: routes[routeIdx]?.name || '',
    });
  }

  async function renderMatchedSourcePanel() {
    const body = container.querySelector('#source-match-body');
    if (!body) return;

    if (sourceMatches.length === 0) {
      body.innerHTML = `
        <div class="empty-state" style="padding:26px 10px">
          <div class="empty-state-title">没有已启用的动漫源</div>
          <div>请前往「动漫源」页面启用内置测试源或添加新规则</div>
        </div>
      `;
      return;
    }

    const currentSource = sourceMatches[selectedSourceIdx] || sourceMatches[0];
    const candidates = currentSource?.items || [];
    const currentCandidate = candidates[selectedCandidateIdx] || candidates[0];

    let routes = [];
    let routeError = '';
    if (currentCandidate) {
      try {
        routes = await ensureCandidateRoutes(currentSource, currentCandidate);
      } catch (err) {
        routeError = err.message;
      }
    }

    if (selectedRouteIdx >= routes.length) selectedRouteIdx = 0;
    const currentRoute = routes[selectedRouteIdx];
    const episodes = currentRoute?.episodes || [];

    body.innerHTML = `
      <!-- Source Plugin Tabs -->
      <div class="source-tabs" id="detail-source-tabs">
        ${sourceMatches
          .map(
            (src, i) => `
            <button class="pill-tab ${i === selectedSourceIdx ? 'active' : ''}" data-src-idx="${i}">
              <span class="status-dot ${src.ok ? 'ok' : 'error'}"></span>
              <span>${escapeHtml(src.sourceName)}</span>
              <span style="opacity:0.65;font-size:11px" class="tabular">${src.ok ? `${src.items.length} 条` : '失败'}</span>
            </button>`
          )
          .join('')}
      </div>

      ${
        !currentSource.ok
          ? `<div class="banner">源「${escapeHtml(currentSource.sourceName)}」搜索失败：${escapeHtml(currentSource.error || '网络异常')}</div>`
          : candidates.length === 0
            ? `<div style="padding:18px 0;color:var(--text-tertiary);font-size:13px">该源未搜索到匹配条目，可尝试修改上方搜索词后重新匹配。</div>`
            : `
              ${
                candidates.length > 1
                  ? `<div style="display:flex;align-items:center;gap:8px;margin-bottom:12px;font-size:12.5px">
                       <span style="color:var(--text-tertiary)">匹配结果：</span>
                       <select id="detail-candidate-select" class="select" style="height:29px;font-size:12.5px">
                         ${candidates
                           .map(
                             (c, idx) =>
                               `<option value="${idx}" ${idx === selectedCandidateIdx ? 'selected' : ''}>${escapeHtml(c.title)}${c.remarks ? ` (${escapeHtml(c.remarks)})` : ''}</option>`
                           )
                           .join('')}
                       </select>
                     </div>`
                  : ''
              }

              ${
                routeError
                  ? `<div class="banner">剧集线路解析失败：${escapeHtml(routeError)}</div>`
                  : routes.length === 0
                    ? `<div style="padding:14px 0;color:var(--text-tertiary);font-size:13px">未解析到可播放线路</div>`
                    : `
                      <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px;margin-bottom:12px">
                        <div class="source-tabs" style="margin:0" id="detail-route-tabs">
                          ${routes
                            .map(
                              (r, rIdx) =>
                                `<button class="pill-tab ${rIdx === selectedRouteIdx ? 'active' : ''}" data-route-idx="${rIdx}">${escapeHtml(r.name)} (${r.episodes.length})</button>`
                            )
                            .join('')}
                        </div>
                      </div>

                      <div class="episode-grid" id="detail-episode-grid">
                        ${episodes
                          .map((ep, eIdx) => {
                            const prog = progressByEp.get(Number(ep.number));
                            const pct = prog && prog.duration_sec > 0 ? Math.min(100, Math.round((prog.position_sec / prog.duration_sec) * 100)) : 0;
                            return `
                              <button class="episode-btn" data-ep-idx="${eIdx}" title="${escapeHtml(ep.title)}">
                                <span class="episode-btn-title">${escapeHtml(ep.title)}</span>
                                <span class="episode-btn-sub">${prog ? `已看 ${formatTime(prog.position_sec)}` : ep.type === 'hls' ? 'HLS .m3u8' : '直链视频'}</span>
                                ${pct > 0 ? `<span class="episode-btn-bar" style="width:${pct}%"></span>` : ''}
                              </button>
                            `;
                          })
                          .join('')}
                      </div>
                    `
              }
            `
      }
    `;

    body.querySelectorAll('#detail-source-tabs .pill-tab').forEach((btn) => {
      btn.addEventListener('click', () => {
        selectedSourceIdx = Number(btn.getAttribute('data-src-idx'));
        selectedCandidateIdx = 0;
        selectedRouteIdx = 0;
        renderMatchedSourcePanel();
      });
    });

    body.querySelector('#detail-candidate-select')?.addEventListener('change', (e) => {
      selectedCandidateIdx = Number(e.target.value);
      selectedRouteIdx = 0;
      renderMatchedSourcePanel();
    });

    body.querySelectorAll('#detail-route-tabs .pill-tab').forEach((btn) => {
      btn.addEventListener('click', () => {
        selectedRouteIdx = Number(btn.getAttribute('data-route-idx'));
        renderMatchedSourcePanel();
      });
    });

    body.querySelectorAll('#detail-episode-grid .episode-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const epObj = episodes[Number(btn.getAttribute('data-ep-idx'))];
        if (!epObj) return;
        launchPlayer(currentSource.sourceId, currentSource.sourceName, routes, selectedRouteIdx, epObj);
      });
    });
    applyStagger(body, '#detail-episode-grid .episode-btn', { stepMs: 14, maxItems: 16, className: 'stagger-row' });

    // Wire up Hero Play button once routes are available
    const heroPlayBtn = container.querySelector('#detail-play-primary');
    heroPlayBtn.onclick = () => {
      if (!episodes.length) {
        showToast('当前源暂无可播放分集，请先选择可用动漫源');
        return;
      }
      const targetEpNum = latestProgress ? Number(latestProgress.episode_number) : episodes[0].number;
      const targetEp = episodes.find((e) => Number(e.number) === targetEpNum) || episodes[0];
      launchPlayer(currentSource.sourceId, currentSource.sourceName, routes, selectedRouteIdx, targetEp);
    };
  }

  async function runSourceSearch(keyword) {
    const body = container.querySelector('#source-match-body');
    body.innerHTML = `<div style="padding:18px 0;color:var(--text-secondary);font-size:13px">正在检索动漫源「${escapeHtml(keyword)}」…</div>`;
    try {
      const res = await api.searchSources(keyword);
      sourceMatches = res.results || [];
      // Prefer previously watched source if available
      if (latestProgress?.source_id) {
        const idx = sourceMatches.findIndex((s) => s.sourceId === latestProgress.source_id && s.items.length > 0);
        if (idx >= 0) selectedSourceIdx = idx;
      } else {
        const firstWithItems = sourceMatches.findIndex((s) => s.ok && s.items.length > 0);
        selectedSourceIdx = firstWithItems >= 0 ? firstWithItems : 0;
      }
      selectedCandidateIdx = 0;
      selectedRouteIdx = 0;
      await renderMatchedSourcePanel();
    } catch (err) {
      body.innerHTML = `<div class="banner">源匹配出错：${escapeHtml(err.message)}</div>`;
    }
  }

  container.querySelector('#source-match-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const kw = container.querySelector('#source-match-keyword').value.trim();
    if (kw) runSourceSearch(kw);
  });

  await runSourceSearch(displayTitle);
}
