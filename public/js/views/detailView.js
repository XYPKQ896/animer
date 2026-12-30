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

function renderMetricsHtml(sub) {
  return `
    ${sub.score > 0 ? `<span class="metric-score">${icon('star')} ${Number(sub.score).toFixed(1)}</span>` : ''}
    ${sub.rank ? `<span class="tag tabular">Bangumi #${sub.rank}</span>` : ''}
    ${sub.platform ? `<span class="tag">${escapeHtml(sub.platform)}</span>` : ''}
    ${sub.airDate ? `<span class="tabular">首播 ${escapeHtml(sub.airDate)}</span>` : ''}
    ${sub.totalEpisodes ? `<span class="tabular">共 ${sub.totalEpisodes} 话</span>` : ''}
  `;
}

function renderEpisodesSectionHtml(episodes = []) {
  if (!episodes?.length) return '';
  const mainEps = episodes.filter((e) => e.type === 0);
  if (!mainEps.length) return '';
  return `
    <section class="panel-card">
      <div class="panel-header">
        <h2 class="panel-title">Bangumi 官方分集目录</h2>
        <span style="font-size:12px;color:var(--text-tertiary)">${episodes.length} 集</span>
      </div>
      <div class="bgm-ep-list">
        ${mainEps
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
    </section>
  `;
}

function renderInfoboxHtml(infobox = [], loading = false) {
  if (loading) {
    return `
      <div class="detail-skeleton-lines" style="padding:0">
        <div class="skeleton-line full"></div>
        <div class="skeleton-line short"></div>
        <div class="skeleton-line full"></div>
        <div class="skeleton-line md"></div>
      </div>
    `;
  }
  if (!infobox?.length) {
    return `<div style="color:var(--text-tertiary);font-size:13px">暂无详细制作信息</div>`;
  }
  return `
    <div class="infobox-list">
      ${infobox
        .map(
          (row) => `
          <div class="infobox-row">
            <span class="infobox-key">${escapeHtml(row.key)}</span>
            <span class="infobox-val selectable">${escapeHtml(row.value)}</span>
          </div>`
        )
        .join('')}
    </div>
  `;
}

export async function renderDetailView(container, app, params = {}) {
  const animeId = String(params.id || '');
  if (!animeId) {
    app.navigate('schedule');
    return;
  }

  const navToken = app.navSeq;
  const isCurrent = () => (typeof app.isNavCurrent === 'function' ? app.isNavCurrent(navToken) : true);

  const cachedDetail = api.peek(`subject:${animeId}`);
  const preview = cachedDetail || api.getSubjectPreview(animeId);

  let detail = cachedDetail || preview || null;
  let favRecord = null;
  let historyItems = [];
  let sourceMatches = [];
  let selectedSourceIdx = 0;
  let selectedCandidateIdx = 0;
  let selectedRouteIdx = 0;
  let loadedDetailCache = new Map();
  let progressByEp = new Map();
  let latestProgress = null;
  let startedSourceKeyword = '';
  let sourceSearchVersion = 0;

  function rebuildProgressIndex(items = []) {
    progressByEp = new Map();
    latestProgress = null;
    for (const h of items) {
      progressByEp.set(Number(h.episode_number), h);
      if (!latestProgress || h.updated_at > latestProgress.updated_at) {
        latestProgress = h;
      }
    }
  }

  function updatePrimaryPlayLabel() {
    const btn = container.querySelector('#detail-play-primary');
    if (!btn) return;
    btn.innerHTML = `${icon('play')} ${
      latestProgress
        ? `继续播放 第 ${latestProgress.episode_number} 话 (${formatTime(latestProgress.position_sec)})`
        : '立即播放 第 1 话'
    }`;
  }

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
    if (!body || !isCurrent()) return;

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
    if (!isCurrent()) return;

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

    let streamHoverTimer = null;
    const scheduleStreamPrefetch = (epObj) => {
      if (!epObj?.url || !currentSource?.sourceId) return;
      clearTimeout(streamHoverTimer);
      streamHoverTimer = setTimeout(() => {
        if (isCurrent()) {
          api.prefetchEpisodeStream(currentSource.sourceId, epObj.url, { prewarmHls: true });
        }
      }, 160);
    };
    const cancelStreamPrefetch = () => clearTimeout(streamHoverTimer);

    body.querySelectorAll('#detail-episode-grid .episode-btn').forEach((btn) => {
      const epObj = episodes[Number(btn.getAttribute('data-ep-idx'))];
      btn.addEventListener('click', () => {
        if (!epObj) return;
        launchPlayer(currentSource.sourceId, currentSource.sourceName, routes, selectedRouteIdx, epObj);
      });
      if (epObj) {
        btn.addEventListener('mouseenter', () => scheduleStreamPrefetch(epObj));
        btn.addEventListener('focus', () => scheduleStreamPrefetch(epObj));
        btn.addEventListener('mouseleave', cancelStreamPrefetch);
        btn.addEventListener('blur', cancelStreamPrefetch);
      }
    });
    applyStagger(body, '#detail-episode-grid .episode-btn', { stepMs: 14, maxItems: 16, className: 'stagger-row' });

    // Wire up Hero Play button once routes are available
    const heroPlayBtn = container.querySelector('#detail-play-primary');
    if (heroPlayBtn) {
      const resolvePrimaryEp = () => {
        if (!episodes.length) return null;
        const targetEpNum = latestProgress ? Number(latestProgress.episode_number) : episodes[0].number;
        return episodes.find((e) => Number(e.number) === targetEpNum) || episodes[0];
      };
      heroPlayBtn.onclick = () => {
        const targetEp = resolvePrimaryEp();
        if (!targetEp) {
          showToast('当前源暂无可播放分集，请先选择可用动漫源');
          return;
        }
        launchPlayer(currentSource.sourceId, currentSource.sourceName, routes, selectedRouteIdx, targetEp);
      };
      heroPlayBtn.onmouseenter = () => scheduleStreamPrefetch(resolvePrimaryEp());
      heroPlayBtn.onfocus = () => scheduleStreamPrefetch(resolvePrimaryEp());
      heroPlayBtn.onmouseleave = cancelStreamPrefetch;
      heroPlayBtn.onblur = cancelStreamPrefetch;
    }
  }

  async function runSourceSearch(keyword) {
    const cleanKw = String(keyword || '').trim();
    if (!cleanKw) return;
    startedSourceKeyword = cleanKw;
    const reqVer = ++sourceSearchVersion;
    const body = container.querySelector('#source-match-body');
    if (body) {
      body.innerHTML = `<div style="padding:18px 0;color:var(--text-secondary);font-size:13px">正在检索动漫源「${escapeHtml(cleanKw)}」…</div>`;
    }
    try {
      const res = await api.searchSources(cleanKw);
      if (!isCurrent() || reqVer !== sourceSearchVersion) return;
      sourceMatches = res.results || [];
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
      if (!isCurrent() || reqVer !== sourceSearchVersion) return;
      if (body) body.innerHTML = `<div class="banner">源匹配出错：${escapeHtml(err.message)}</div>`;
    }
  }

  function mountDetailShell(sub, { isPreview = false } = {}) {
    const displayTitle = sub.titleCn || sub.title || `番剧 #${animeId}`;
    app.setTopbarTitle(displayTitle);
    const backdropUrl = sub.cover || '/demo-upstream/posters/frieren.svg';
    const coverUrl = sub.coverLarge || sub.cover || '/demo-upstream/posters/frieren.svg';
    const bgmUrl = sub.bgmUrl || `https://bgm.tv/subject/${animeId}`;

    container.innerHTML = `
      <section class="detail-hero-wrap">
        <div class="detail-backdrop" id="detail-backdrop" style="background-image:url('${escapeHtml(backdropUrl)}')"></div>
        <div class="detail-backdrop-fade"></div>
        <div class="detail-hero">
          <img class="detail-cover" id="detail-cover-img" src="${escapeHtml(coverUrl)}" alt="${escapeHtml(displayTitle)}" fetchpriority="high" decoding="async" />
          <div class="detail-info">
            <h1 id="detail-title">${escapeHtml(displayTitle)}</h1>
            <div class="detail-orig-title ${sub.title && sub.title !== displayTitle ? '' : 'hidden'}" id="detail-orig-title">${escapeHtml(sub.title || '')}</div>

            <div class="detail-metrics" id="detail-metrics">
              ${renderMetricsHtml(sub)}
            </div>

            <div class="detail-tags ${sub.tags?.length ? '' : 'hidden'}" id="detail-tags">
              ${(sub.tags || []).map((t) => `<span class="tag">${escapeHtml(t)}</span>`).join('')}
            </div>

            <p class="detail-summary selectable" id="detail-summary">${escapeHtml(sub.summary || (isPreview ? '正在加载番剧简介…' : '暂无简介'))}</p>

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

              <a class="btn" id="detail-bgm-link" href="${escapeHtml(bgmUrl)}" target="_blank" rel="noreferrer">${icon('external')} Bangumi</a>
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
          <div id="detail-episodes-slot">
            ${isPreview ? '' : renderEpisodesSectionHtml(sub.episodes)}
          </div>
        </div>

        <!-- Right Sidebar: Staff / Infobox -->
        <aside class="panel-card">
          <div class="panel-header">
            <h2 class="panel-title">作品信息</h2>
          </div>
          <div id="detail-infobox-slot">
            ${renderInfoboxHtml(sub.infobox, isPreview)}
          </div>
        </aside>
      </div>
    `;

    enhanceImageFade(container, '.detail-cover');

    const favSelect = container.querySelector('#detail-fav-select');
    favSelect.addEventListener('change', async () => {
      const val = favSelect.value;
      const cur = detail || sub;
      try {
        if (!val) {
          await api.deleteFavorite(animeId);
          showToast('已移出追番列表');
        } else {
          await api.upsertFavorite({
            anime_id: animeId,
            title: cur.title,
            title_cn: cur.titleCn,
            cover: cur.cover,
            score: cur.score,
            total_eps: cur.totalEpisodes,
            air_date: cur.airDate,
            status: val,
          });
          const label = FAV_OPTIONS.find((x) => x.value === val)?.label || val;
          showToast(`已标记为「${label}」`);
        }
      } catch (err) {
        showToast(`收藏操作失败：${err.message}`);
      }
    });

    container.querySelector('#source-match-form').addEventListener('submit', (e) => {
      e.preventDefault();
      const kw = container.querySelector('#source-match-keyword').value.trim();
      if (kw) runSourceSearch(kw);
    });
  }

  function hydrateDetailInPlace(fullDetail) {
    const displayTitle = fullDetail.titleCn || fullDetail.title || `番剧 #${animeId}`;
    app.setTopbarTitle(displayTitle);

    const titleEl = container.querySelector('#detail-title');
    if (titleEl) titleEl.textContent = displayTitle;
    const origEl = container.querySelector('#detail-orig-title');
    if (origEl) {
      if (fullDetail.title && fullDetail.title !== displayTitle) {
        origEl.textContent = fullDetail.title;
        origEl.classList.remove('hidden');
      } else {
        origEl.classList.add('hidden');
      }
    }
    const metricsEl = container.querySelector('#detail-metrics');
    if (metricsEl) metricsEl.innerHTML = renderMetricsHtml(fullDetail);

    const tagsEl = container.querySelector('#detail-tags');
    if (tagsEl) {
      if (fullDetail.tags?.length) {
        tagsEl.innerHTML = fullDetail.tags.map((t) => `<span class="tag">${escapeHtml(t)}</span>`).join('');
        tagsEl.classList.remove('hidden');
      } else {
        tagsEl.classList.add('hidden');
      }
    }

    const summaryEl = container.querySelector('#detail-summary');
    if (summaryEl) summaryEl.textContent = fullDetail.summary || '暂无简介';

    const epSlot = container.querySelector('#detail-episodes-slot');
    if (epSlot) epSlot.innerHTML = renderEpisodesSectionHtml(fullDetail.episodes);

    const infoSlot = container.querySelector('#detail-infobox-slot');
    if (infoSlot) infoSlot.innerHTML = renderInfoboxHtml(fullDetail.infobox, false);

    const favSelect = container.querySelector('#detail-fav-select');
    if (favSelect && favRecord?.status) {
      favSelect.value = favRecord.status;
    }

    const kwInput = container.querySelector('#source-match-keyword');
    if (kwInput && !kwInput.value.trim()) {
      kwInput.value = displayTitle;
    }

    updatePrimaryPlayLabel();
  }

  // Case 1 & 2: Instant mount when cachedDetail or preview metadata is already available
  if (preview) {
    mountDetailShell(preview, { isPreview: !cachedDetail });
    const initialTitle = preview.titleCn || preview.title || '';

    // Fire Bangumi full detail, favorites, history, AND source matching ALL in parallel!
    const sourcePromise = initialTitle ? runSourceSearch(initialTitle) : Promise.resolve();

    try {
      const [subDetail, favRes, histRes] = await Promise.all([
        cachedDetail ? Promise.resolve(cachedDetail) : api.getSubject(animeId),
        api.listFavorites('all'),
        api.getAnimeHistory(animeId),
      ]);
      if (!isCurrent()) return;

      detail = subDetail;
      api.rememberSubjectPreview(subDetail);
      favRecord = (favRes.items || []).find((f) => String(f.anime_id) === animeId) || null;
      historyItems = histRes.items || [];
      rebuildProgressIndex(historyItems);
      hydrateDetailInPlace(subDetail);

      const officialTitle = subDetail.titleCn || subDetail.title || `番剧 #${animeId}`;
      if (officialTitle && officialTitle !== startedSourceKeyword) {
        const kwInput = container.querySelector('#source-match-keyword');
        if (kwInput) kwInput.value = officialTitle;
        await runSourceSearch(officialTitle);
      } else {
        await sourcePromise;
        if (isCurrent() && historyItems.length > 0 && sourceMatches.length > 0) {
          await renderMatchedSourcePanel();
        }
      }
    } catch (err) {
      if (!isCurrent()) return;
      const summaryEl = container.querySelector('#detail-summary');
      if (summaryEl && !cachedDetail) {
        summaryEl.textContent = `详细信息加载失败：${err.message}`;
      }
    }
    return;
  }

  // Case 3: Cold deep-link (no preview metadata yet) -> show cinema skeleton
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

  try {
    const [subDetail, favRes, histRes] = await Promise.all([
      api.getSubject(animeId),
      api.listFavorites('all'),
      api.getAnimeHistory(animeId),
    ]);
    if (!isCurrent()) return;
    detail = subDetail;
    api.rememberSubjectPreview(subDetail);
    favRecord = (favRes.items || []).find((f) => String(f.anime_id) === animeId) || null;
    historyItems = histRes.items || [];
    rebuildProgressIndex(historyItems);
  } catch (err) {
    if (!isCurrent()) return;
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
  mountDetailShell(detail, { isPreview: false });
  await runSourceSearch(displayTitle);
}
