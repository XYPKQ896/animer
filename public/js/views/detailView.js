import { api, escapeHtml, formatTime } from '../api.js';
import {
  buildEpisodeGroups,
  findEpisodeByJumpQuery,
  findGroupIndexForEpisode,
  renderEpisodeNavigatorHtml,
} from '../components/episodeNavigator.js';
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

function extractAliases(infobox = []) {
  if (!Array.isArray(infobox)) return [];
  const out = [];
  const seen = new Set();
  for (const row of infobox) {
    const key = String(row?.key || '').trim();
    if (!/(别名|中文名|^alias$)/i.test(key)) continue;
    const parts = String(row?.value || '').split(/[\/、|,，\n]+/);
    for (const part of parts) {
      const clean = part.trim();
      if (clean.length < 2 || clean.length > 36) continue;
      const low = clean.toLowerCase();
      if (seen.has(low)) continue;
      seen.add(low);
      out.push(clean);
      if (out.length >= 6) return out;
    }
  }
  return out;
}

function getMatchConfidenceClass(score = 0) {
  if (score >= 0.72) return 'match-high';
  if (score >= 0.45) return 'match-med';
  return 'match-low';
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
  let smartMatchMeta = { recommended: null, binding: null, keywords: [] };
  let selectedSourceIdx = 0;
  let selectedCandidateIdx = 0;
  let selectedRouteIdx = 0;
  let preferredRouteName = '';
  let epOrder = 'asc';
  let activeEpGroupIdx = null;
  let lastEpGroupRouteKey = '';
  let loadedDetailCache = new Map();
  let progressByEp = new Map();
  let latestProgress = null;
  let startedSourceKeyword = '';
  let startedAliasesKey = '';
  let sourceSearchVersion = 0;
  let userManualSelection = false;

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

  function launchPlayer(sourceId, sourceName, candidate, routes, routeIdx, epObj) {
    app.state.activePlaySession = {
      anime: detail,
      sourceId,
      sourceName,
      candidateId: candidate?.id ? String(candidate.id) : '',
      candidateTitle: candidate?.title || '',
      binding: smartMatchMeta.binding || null,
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

  async function persistManualBinding(src, cand, routeName = '', { silent = false } = {}) {
    if (!src?.sourceId || !cand?.id) return;
    const kwInput = container.querySelector('#source-match-keyword');
    try {
      const res = await api.saveSourceBinding({
        animeId,
        sourceId: src.sourceId,
        sourceName: src.sourceName || '',
        candidateId: String(cand.id),
        candidateTitle: cand.title || '',
        routeName: routeName || '',
        customKeyword: kwInput ? kwInput.value.trim() : '',
      });
      if (!isCurrent()) return;
      smartMatchMeta.binding = res.binding || null;
      if (!silent) {
        showToast(`已记住本番播放源：${src.sourceName}${routeName ? ` · ${routeName}` : ''}`);
      }
    } catch {
      // ignore non-critical binding persistence failure
    }
  }

  async function renderMatchedSourcePanel({ saveBindingAfter = false } = {}) {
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
    if (selectedCandidateIdx >= candidates.length) selectedCandidateIdx = 0;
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

    if (preferredRouteName && routes.length > 0) {
      const matchedIdx = routes.findIndex((r) => r.name === preferredRouteName);
      if (matchedIdx >= 0) selectedRouteIdx = matchedIdx;
      preferredRouteName = '';
    }
    if (selectedRouteIdx >= routes.length) selectedRouteIdx = 0;
    const currentRoute = routes[selectedRouteIdx];
    const episodes = currentRoute?.episodes || [];
    const routeGroupKey = `${currentSource?.sourceId || ''}::${currentCandidate?.id || ''}::${currentRoute?.name || ''}::${episodes.length}`;
    const epGroups = buildEpisodeGroups(episodes, { pageSize: 50, order: epOrder });
    const latestEpNum = Number(latestProgress?.episode_number || 0);
    if (
      activeEpGroupIdx === null ||
      routeGroupKey !== lastEpGroupRouteKey ||
      activeEpGroupIdx >= epGroups.length
    ) {
      activeEpGroupIdx = findGroupIndexForEpisode(epGroups, latestEpNum);
      lastEpGroupRouteKey = routeGroupKey;
    }
    const activeEpGroup = epGroups[activeEpGroupIdx] || epGroups[0] || { items: [] };

    if (saveBindingAfter && currentSource && currentCandidate) {
      await persistManualBinding(currentSource, currentCandidate, currentRoute?.name || '');
      if (!isCurrent()) return;
    }

    const binding = smartMatchMeta.binding;
    const recommended = smartMatchMeta.recommended;
    const primaryKeyword = smartMatchMeta.keywords?.[0] || '';
    const usedFallbackKw =
      currentCandidate?.matchedKeyword &&
      primaryKeyword &&
      currentCandidate.matchedKeyword !== primaryKeyword;
    const isLowConfidence = Boolean(currentCandidate && Number(currentCandidate.score || 0) < 0.45);

    const statusBarHtml = (() => {
      if (binding) {
        return `
          <div class="smart-match-bar">
            <span>
              <span class="tag tag-blue" style="margin-right:6px">已记忆</span>
              已为本番记住「<strong>${escapeHtml(binding.source_name || binding.source_id)}</strong>${binding.candidate_title ? ` · ${escapeHtml(binding.candidate_title)}` : ''}${binding.route_name ? ` · ${escapeHtml(binding.route_name)}` : ''}」
            </span>
            <button type="button" class="btn btn-ghost btn-sm" id="btn-clear-source-binding" style="height:24px;padding:0 8px;font-size:11.5px">恢复智能推荐</button>
          </div>
        `;
      }
      if (usedFallbackKw) {
        return `
          <div class="smart-match-bar">
            <span>
              <span class="tag tag-ok" style="margin-right:6px">智能兜底</span>
              主词无高匹配结果，已自动用关键词「<strong>${escapeHtml(currentCandidate.matchedKeyword)}</strong>」命中（匹配度 <strong class="tabular">${Math.round(Number(currentCandidate.score || 0) * 100)}%</strong>）
            </span>
          </div>
        `;
      }
      return '';
    })();

    const lowConfBannerHtml = isLowConfidence
      ? `<div class="banner" style="margin:0 0 12px;padding:8px 12px;font-size:12px">
           <span>当前命中条目相似度较低（${Math.round(Number(currentCandidate.score || 0) * 100)}%），可能并非目标番剧，建议核对候选列表或修改搜索词重新匹配。</span>
         </div>`
      : '';

    body.innerHTML = `
      <!-- Source Plugin Tabs -->
      <div class="source-tabs" id="detail-source-tabs">
        ${sourceMatches
          .map((src, i) => {
            const isBoundTab = Boolean(binding && binding.source_id === src.sourceId);
            const isRecTab = Boolean(!binding && recommended && recommended.sourceId === src.sourceId && src.bestScore >= 0.45);
            const pct = Math.round(Number(src.bestScore || 0) * 100);
            const scoreBadge =
              src.ok && src.items.length > 0
                ? `<span class="match-score-pill ${getMatchConfidenceClass(src.bestScore)} tabular">${pct}%</span>`
                : `<span style="opacity:0.65;font-size:11px" class="tabular">${src.ok ? '0 条' : '失败'}</span>`;
            const extraTag = isBoundTab
              ? `<span class="match-role-tag bound">记忆</span>`
              : isRecTab
                ? `<span class="match-role-tag rec">推荐</span>`
                : '';
            return `
              <button class="pill-tab ${i === selectedSourceIdx ? 'active' : ''}" data-src-idx="${i}">
                <span class="status-dot ${src.ok ? 'ok' : 'error'}"></span>
                <span>${escapeHtml(src.sourceName)}</span>
                ${extraTag}
                ${scoreBadge}
              </button>`;
          })
          .join('')}
      </div>

      ${statusBarHtml}
      ${lowConfBannerHtml}

      ${
        !currentSource.ok
          ? `<div class="banner">源「${escapeHtml(currentSource.sourceName)}」搜索失败：${escapeHtml(currentSource.error || '网络异常')}</div>`
          : candidates.length === 0
            ? `<div style="padding:18px 0;color:var(--text-tertiary);font-size:13px">该源未搜索到匹配条目，可尝试修改上方搜索词后重新匹配。</div>`
            : `
              ${
                candidates.length > 1
                  ? `<div style="display:flex;align-items:center;gap:8px;margin-bottom:12px;font-size:12.5px;flex-wrap:wrap">
                       <span style="color:var(--text-tertiary)">匹配结果：</span>
                       <select id="detail-candidate-select" class="select" style="height:29px;font-size:12.5px;max-width:100%">
                         ${candidates
                           .map(
                             (c, idx) =>
                               `<option value="${idx}" ${idx === selectedCandidateIdx ? 'selected' : ''}>${escapeHtml(c.title)}${c.remarks ? ` (${escapeHtml(c.remarks)})` : ''} · 匹配 ${Math.round(Number(c.score || 0) * 100)}%</option>`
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

                      ${renderEpisodeNavigatorHtml({
                        totalCount: episodes.length,
                        groups: epGroups,
                        activeGroupIdx: activeEpGroupIdx,
                        order: epOrder,
                        compact: false,
                        hasTarget: latestEpNum > 0,
                        idPrefix: 'detail-ep',
                      })}

                      <div class="episode-grid" id="detail-episode-grid">
                        ${activeEpGroup.items
                          .map(({ ep, origIndex }) => {
                            const prog = progressByEp.get(Number(ep.number));
                            const isLatest = latestEpNum > 0 && Number(ep.number) === latestEpNum;
                            const pct = prog && prog.duration_sec > 0 ? Math.min(100, Math.round((prog.position_sec / prog.duration_sec) * 100)) : 0;
                            return `
                              <button class="episode-btn${isLatest ? ' is-current-progress' : ''}" data-ep-idx="${origIndex}" title="${escapeHtml(ep.title)}">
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

    body.querySelector('#btn-clear-source-binding')?.addEventListener('click', async () => {
      try {
        await api.deleteSourceBinding(animeId);
        smartMatchMeta.binding = null;
        userManualSelection = false;
        showToast('已恢复智能推荐选源');
        await runSmartSourceMatch({ force: true });
      } catch (err) {
        showToast(`清除记忆失败：${err.message}`);
      }
    });

    body.querySelectorAll('#detail-source-tabs .pill-tab').forEach((btn) => {
      btn.addEventListener('click', () => {
        const nextIdx = Number(btn.getAttribute('data-src-idx'));
        if (nextIdx === selectedSourceIdx) return;
        userManualSelection = true;
        selectedSourceIdx = nextIdx;
        selectedCandidateIdx = 0;
        selectedRouteIdx = 0;
        preferredRouteName = '';
        const nextSrc = sourceMatches[nextIdx];
        renderMatchedSourcePanel({ saveBindingAfter: Boolean(nextSrc?.ok && nextSrc?.items?.length > 0) });
      });
    });

    body.querySelector('#detail-candidate-select')?.addEventListener('change', (e) => {
      userManualSelection = true;
      selectedCandidateIdx = Number(e.target.value);
      selectedRouteIdx = 0;
      preferredRouteName = '';
      renderMatchedSourcePanel({ saveBindingAfter: true });
    });

    body.querySelectorAll('#detail-route-tabs .pill-tab').forEach((btn) => {
      btn.addEventListener('click', () => {
        const nextRoute = Number(btn.getAttribute('data-route-idx'));
        if (nextRoute === selectedRouteIdx) return;
        userManualSelection = true;
        selectedRouteIdx = nextRoute;
        preferredRouteName = '';
        activeEpGroupIdx = null;
        renderMatchedSourcePanel({ saveBindingAfter: true });
      });
    });

    const pulseDetailEpBtn = (origIdx) => {
      const targetBtn = body.querySelector(`#detail-episode-grid [data-ep-idx="${origIdx}"]`);
      if (!targetBtn) return;
      targetBtn.scrollIntoView({ block: 'center', behavior: 'smooth' });
      targetBtn.classList.remove('is-jump-highlight');
      void targetBtn.offsetWidth;
      targetBtn.classList.add('is-jump-highlight');
    };

    body.querySelector('#detail-ep-order-btn')?.addEventListener('click', () => {
      epOrder = epOrder === 'desc' ? 'asc' : 'desc';
      const nextGroups = buildEpisodeGroups(episodes, { pageSize: 50, order: epOrder });
      activeEpGroupIdx = findGroupIndexForEpisode(nextGroups, latestEpNum);
      renderMatchedSourcePanel({ saveBindingAfter: false });
    });

    body.querySelector('#detail-ep-locate-btn')?.addEventListener('click', () => {
      const targetGroup = findGroupIndexForEpisode(epGroups, latestEpNum);
      const targetOrigIdx = episodes.findIndex((x) => Number(x.number) === latestEpNum);
      if (targetGroup !== activeEpGroupIdx) {
        activeEpGroupIdx = targetGroup;
        renderMatchedSourcePanel({ saveBindingAfter: false }).then(() => {
          if (targetOrigIdx >= 0) requestAnimationFrame(() => pulseDetailEpBtn(targetOrigIdx));
        });
      } else if (targetOrigIdx >= 0) {
        pulseDetailEpBtn(targetOrigIdx);
      }
    });

    body.querySelectorAll('#detail-ep-group-tabs [data-ep-group]').forEach((btn) => {
      btn.addEventListener('click', () => {
        activeEpGroupIdx = Number(btn.getAttribute('data-ep-group') || 0);
        renderMatchedSourcePanel({ saveBindingAfter: false });
      });
    });

    const runDetailJump = (playDirect = false) => {
      const input = body.querySelector('#detail-ep-jump-input');
      const query = input?.value || '';
      const found = findEpisodeByJumpQuery(episodes, query);
      if (!found) {
        if (query.trim()) showToast(`未找到匹配「${query.trim()}」的剧集`);
        return;
      }
      if (playDirect) {
        launchPlayer(currentSource.sourceId, currentSource.sourceName, currentCandidate, routes, selectedRouteIdx, found.ep);
        return;
      }
      const targetGroup = findGroupIndexForEpisode(epGroups, found.ep.number);
      if (targetGroup !== activeEpGroupIdx) {
        activeEpGroupIdx = targetGroup;
        renderMatchedSourcePanel({ saveBindingAfter: false }).then(() => {
          requestAnimationFrame(() => pulseDetailEpBtn(found.origIndex));
        });
      } else {
        pulseDetailEpBtn(found.origIndex);
      }
    };

    body.querySelector('#detail-ep-jump-btn')?.addEventListener('click', () => runDetailJump(false));
    body.querySelector('#detail-ep-jump-input')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        runDetailJump(e.shiftKey);
      }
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
        launchPlayer(currentSource.sourceId, currentSource.sourceName, currentCandidate, routes, selectedRouteIdx, epObj);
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
        launchPlayer(currentSource.sourceId, currentSource.sourceName, currentCandidate, routes, selectedRouteIdx, targetEp);
      };
      heroPlayBtn.onmouseenter = () => scheduleStreamPrefetch(resolvePrimaryEp());
      heroPlayBtn.onfocus = () => scheduleStreamPrefetch(resolvePrimaryEp());
      heroPlayBtn.onmouseleave = cancelStreamPrefetch;
      heroPlayBtn.onblur = cancelStreamPrefetch;
    }
  }

  async function runSmartSourceMatch({ keyword = '', force = false, autoFallback = true } = {}) {
    const sub = detail || preview || {};
    const titleCn = sub.titleCn || '';
    const title = sub.title || '';
    const aliases = extractAliases(sub.infobox);
    const cleanKw = String(keyword || '').trim();
    const displayKw = cleanKw || titleCn || title;
    if (!displayKw) return;

    startedSourceKeyword = displayKw;
    startedAliasesKey = aliases.join('|');
    const reqVer = ++sourceSearchVersion;
    const body = container.querySelector('#source-match-body');
    if (body) {
      body.innerHTML = `<div style="padding:18px 0;color:var(--text-secondary);font-size:13px">正在智能匹配动漫源「${escapeHtml(displayKw)}」…</div>`;
    }
    try {
      const res = await api.smartMatchSources(
        {
          animeId,
          titleCn,
          title,
          aliases,
          airDate: sub.airDate || '',
          keyword: cleanKw,
          autoFallback,
        },
        { force }
      );
      if (!isCurrent() || reqVer !== sourceSearchVersion) return;

      sourceMatches = res.results || [];
      smartMatchMeta = {
        recommended: res.recommended || null,
        binding: res.binding || null,
        keywords: res.keywords || [],
      };

      selectedSourceIdx = 0;
      selectedCandidateIdx = 0;
      selectedRouteIdx = 0;
      preferredRouteName = '';

      if (res.recommended) {
        const recIdx = sourceMatches.findIndex((s) => s.sourceId === res.recommended.sourceId);
        if (recIdx >= 0) {
          selectedSourceIdx = recIdx;
          selectedCandidateIdx = Number(res.recommended.candidateIndex || 0);
          preferredRouteName = res.recommended.routeName || latestProgress?.route_name || '';
        }
      } else if (latestProgress?.source_id) {
        const idx = sourceMatches.findIndex((s) => s.sourceId === latestProgress.source_id && s.items.length > 0);
        if (idx >= 0) {
          selectedSourceIdx = idx;
          preferredRouteName = latestProgress.route_name || '';
        }
      } else {
        const firstWithItems = sourceMatches.findIndex((s) => s.ok && s.items.length > 0);
        selectedSourceIdx = firstWithItems >= 0 ? firstWithItems : 0;
      }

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
      if (kw) {
        userManualSelection = false;
        runSmartSourceMatch({ keyword: kw, force: true, autoFallback: true });
      }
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

    // Fire Bangumi full detail, favorites, history, AND smart source matching ALL in parallel!
    const sourcePromise = initialTitle ? runSmartSourceMatch() : Promise.resolve();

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

      await sourcePromise;
      if (!isCurrent()) return;

      const officialTitle = subDetail.titleCn || subDetail.title || `番剧 #${animeId}`;
      const fullAliases = extractAliases(subDetail.infobox);
      const bestExistingScore = sourceMatches.reduce((m, s) => Math.max(m, Number(s.bestScore || 0)), 0);
      const shouldReRunWithFullMeta =
        !userManualSelection &&
        ((officialTitle && officialTitle !== startedSourceKeyword) ||
          (bestExistingScore < 0.62 && fullAliases.length > 0 && fullAliases.join('|') !== startedAliasesKey));

      if (shouldReRunWithFullMeta) {
        const kwInput = container.querySelector('#source-match-keyword');
        if (kwInput) kwInput.value = officialTitle;
        await runSmartSourceMatch({ force: false });
      } else if (historyItems.length > 0 && sourceMatches.length > 0) {
        await renderMatchedSourcePanel();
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

  mountDetailShell(detail, { isPreview: false });
  await runSmartSourceMatch();
}
