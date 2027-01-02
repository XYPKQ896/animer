import { api, escapeHtml, formatTime } from '../../api.js';
import {
  buildEpisodeGroups,
  findEpisodeByJumpQuery,
  findGroupIndexForEpisode,
  renderEpisodeNavigatorHtml,
} from '../../components/episodeNavigator.js';
import { applyStagger, initSlidingIndicator, replayAnimation } from '../../components/motion.js';
import { showToast } from '../../components/toast.js';
import { getDanmakuSourceShortLabel, makeRouteKey } from './playerTemplate.js';

export function createSidePanelController(ctx) {
  const { container, animeId, anime, animeTitle, session, progressMap, dmkConfig, dom, state, danmakuEngine } = ctx;
  const { video, sideBody, ctrlDmkToggle } = dom;

  const sideTabsIndicator = initSlidingIndicator(container.querySelector('#player-side-tabs'), {
    itemSelector: '.side-tab-btn',
  });
  let hoverPrefetchTimer = null;

  function openDanmakuSideTab() {
    state.activeSideTab = 'danmaku';
    container.querySelectorAll('#player-side-tabs .side-tab-btn').forEach((b) => {
      b.classList.toggle('active', b.getAttribute('data-side') === 'danmaku');
    });
    sideTabsIndicator.sync(true);
    renderSidePanel();
  }

  function openSourcesSideTab() {
    state.activeSideTab = 'sources';
    container.querySelectorAll('#player-side-tabs .side-tab-btn').forEach((b) => {
      b.classList.toggle('active', b.getAttribute('data-side') === 'sources');
    });
    sideTabsIndicator.sync(true);
    renderSidePanel();
  }

  function updateDanmakuStatusPill() {
    const pill = container.querySelector('#player-danmaku-pill');
    if (!pill) return;
    const processedLen = danmakuEngine
      ? danmakuEngine.getProcessedComments().length
      : (state.danmakuData.comments || []).length;
    const src = state.danmakuData.source || 'none';
    const srcLabel = getDanmakuSourceShortLabel(src);

    pill.className = 'tag dmk-status-pill';
    if (state.danmakuLoading) {
      pill.textContent = '弹幕加载中…';
      return;
    }
    if (!dmkConfig.enabled) {
      pill.textContent = `弹幕已关闭 (${processedLen})`;
      return;
    }
    if (processedLen > 0) {
      const cls =
        ['bilibili', 'animeko', 'tencent', 'iqiyi', 'gamer', 'dandanplay'].includes(src)
          ? 'tag-ok'
          : src === 'local-xml'
            ? 'tag-blue'
            : 'tag-gold';
      pill.classList.add(cls);
      pill.textContent = srcLabel ? `弹幕 ${processedLen} 条 · ${srcLabel}` : `弹幕 ${processedLen} 条`;
      return;
    }
    pill.classList.add('tag-gold');
    pill.textContent = '弹幕未命中 · 点此排查';
  }

  function toggleDanmaku() {
    dmkConfig.enabled = !dmkConfig.enabled;
    danmakuEngine?.updateConfig({ enabled: dmkConfig.enabled });
    ctrlDmkToggle.classList.toggle('active', dmkConfig.enabled);
    api.updateSettings({ danmakuEnabled: dmkConfig.enabled }).catch(() => {});
    updateDanmakuStatusPill();
    ctx.controls?.showOsd(dmkConfig.enabled ? '弹幕已开启' : '弹幕已关闭');
  }

  function syncDanmakuTabCount() {
    const tabBtn = container.querySelector('#side-tab-danmaku');
    const processed = danmakuEngine
      ? danmakuEngine.getProcessedComments()
      : state.danmakuData.comments || [];
    const processedLen = processed.length;
    if (tabBtn) tabBtn.textContent = `弹幕 (${processedLen})`;
    const shieldBtn = container.querySelector('#dmk-open-shield-panel');
    if (shieldBtn) shieldBtn.textContent = `管理关键词 / 正则屏蔽词 (${dmkConfig.shieldRules.length}) →`;
    updateDanmakuStatusPill();
    if (ctx.heatmap) {
      const dur = Number.isFinite(video.duration) && video.duration > 5 ? video.duration : 0;
      if (dur > 0) ctx.heatmap.setData(processed, dur);
    }
  }

  function addDanmakuSearchHistory(keyword) {
    const kw = String(keyword || '').trim();
    if (!kw) return;
    state.danmakuSearchHistory = [kw, ...state.danmakuSearchHistory.filter((x) => x !== kw)].slice(0, 8);
    api.updateSettings({ danmakuSearchHistory: state.danmakuSearchHistory }).catch(() => {});
  }

  function addShieldRule(rawRule) {
    const rule = String(rawRule || '').trim();
    if (!rule) return false;
    if (dmkConfig.shieldRules.includes(rule)) {
      showToast('该屏蔽规则已存在');
      return false;
    }
    dmkConfig.shieldRules = [rule, ...dmkConfig.shieldRules];
    danmakuEngine?.updateConfig({ shieldRules: [...dmkConfig.shieldRules] });
    api.updateSettings({ danmakuShieldRules: dmkConfig.shieldRules }).catch(() => {});
    syncDanmakuTabCount();
    if (state.activeSideTab === 'danmaku') renderSidePanel();
    return true;
  }

  function removeShieldRule(rule) {
    dmkConfig.shieldRules = dmkConfig.shieldRules.filter((r) => r !== rule);
    danmakuEngine?.updateConfig({ shieldRules: [...dmkConfig.shieldRules] });
    api.updateSettings({ danmakuShieldRules: dmkConfig.shieldRules }).catch(() => {});
    syncDanmakuTabCount();
    if (state.activeSideTab === 'danmaku') renderSidePanel();
  }

  async function loadDanmakuForCurrentEpisode({ titleOverride = '', episodeOverride = null } = {}) {
    if (!state.currentEpisode) return;
    const targetEpNum = Number(episodeOverride ?? state.currentEpisode.number);
    const isDemoSource = state.currentSourceId === 'animer-builtin-demo';
    const tabBtn = container.querySelector('#side-tab-danmaku');
    state.danmakuLoading = true;
    if (tabBtn) tabBtn.textContent = '弹幕 (…)';
    updateDanmakuStatusPill();

    // If playing an offline-cached episode that includes cached danmaku, load it with zero network
    if (state.currentOfflineCache?.cache_id && Number(state.currentOfflineCache.danmaku_count || 0) > 0) {
      try {
        const cachedDmk = await api.getOfflineDanmaku(state.currentOfflineCache.cache_id);
        if (state.isDestroyed || Number(state.currentEpisode?.number) !== targetEpNum) return;
        if (Array.isArray(cachedDmk.comments) && cachedDmk.comments.length > 0) {
          state.danmakuLoading = false;
          state.danmakuData = {
            matched: true,
            source: 'local-xml',
            mode: 'offline',
            animeTitle,
            episodeTitle: state.currentEpisode.title || '',
            count: cachedDmk.count,
            comments: cachedDmk.comments,
            offsetSec: 0,
            diagnostics: [],
          };
          danmakuEngine?.setComments(cachedDmk.comments);
          syncDanmakuTabCount();
          if (state.activeSideTab === 'danmaku') renderSidePanel();
          return;
        }
      } catch {
        // fallback to online danmaku
      }
    }

    try {
      const res = await api.matchDanmaku({
        animeId: state.isLocalMode ? '' : animeId,
        title: titleOverride || anime.title,
        titleCn: titleOverride || anime.titleCn,
        episode: targetEpNum,
        demo: isDemoSource,
      });
      if (state.isDestroyed || Number(state.currentEpisode?.number) !== targetEpNum) return;
      state.danmakuLoading = false;
      state.danmakuData = res;
      dmkConfig.offsetSec = Number(res.offsetSec || 0);
      danmakuEngine?.updateConfig({ offsetSec: dmkConfig.offsetSec });
      danmakuEngine?.setComments(res.comments || []);
      syncDanmakuTabCount();
      if (state.activeSideTab === 'danmaku') renderSidePanel();
    } catch (err) {
      if (state.isDestroyed || Number(state.currentEpisode?.number) !== targetEpNum) return;
      state.danmakuLoading = false;
      state.danmakuData = {
        matched: false,
        source: 'none',
        mode: 'empty',
        count: 0,
        comments: [],
        error: err?.message || '弹幕请求失败',
        diagnostics: [{ provider: 'client', label: '客户端请求', ok: false, count: 0, detail: err?.message || '网络异常' }],
      };
      danmakuEngine?.setComments([]);
      syncDanmakuTabCount();
      if (state.activeSideTab === 'danmaku') renderSidePanel();
    }
  }

  function renderEpisodesTab(eps, tabChanged) {
    const order = state.sideEpOrder === 'desc' ? 'desc' : 'asc';
    const groups = buildEpisodeGroups(eps, { pageSize: 40, order });
    const curEpNum = Number(state.currentEpisode?.number || 0);

    if (
      state.sideEpGroupIdx === undefined ||
      state.sideEpGroupIdx === null ||
      state.sideEpGroupIdx >= groups.length ||
      state.sideEpAutoSyncEpNum !== curEpNum
    ) {
      state.sideEpGroupIdx = findGroupIndexForEpisode(groups, curEpNum);
      state.sideEpAutoSyncEpNum = curEpNum;
    }
    const activeGroup = groups[state.sideEpGroupIdx] || groups[0] || { items: [] };

    sideBody.innerHTML = `
      <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:10px">
        <span style="font-size:12.5px;color:var(--text-secondary)" class="tabular">共 ${eps.length} 集</span>
        <label style="display:flex;align-items:center;gap:6px;font-size:12px;color:var(--text-secondary);cursor:pointer">
          <input type="checkbox" id="toggle-auto-next" ${state.autoPlayNext ? 'checked' : ''} /> 自动连播
        </label>
      </div>
      ${renderEpisodeNavigatorHtml({
        totalCount: eps.length,
        groups,
        activeGroupIdx: state.sideEpGroupIdx,
        order,
        compact: true,
        hasTarget: curEpNum > 0,
        idPrefix: 'side-ep',
      })}
      <div class="episode-grid" style="grid-template-columns:repeat(2, 1fr)">
        ${activeGroup.items
          .map(({ ep, origIndex }) => {
            const isCur = Number(ep.number) === curEpNum;
            const prog = progressMap.get(Number(ep.number));
            const offlineRec = state.offlineMap?.get(Number(ep.number));
            const isOfflineReady = offlineRec?.status === 'ready';
            const pct = prog && prog.duration_sec > 0 ? Math.min(100, Math.round((prog.position_sec / prog.duration_sec) * 100)) : 0;
            return `
              <button class="episode-btn ${isCur ? 'active' : ''}" data-side-ep="${origIndex}" title="${escapeHtml(ep.title)}${isOfflineReady ? '（已离线缓存）' : ''}">
                <span class="episode-btn-title">${escapeHtml(ep.title)}${isOfflineReady ? `<span class="ep-offline-dot" title="已离线缓存"></span>` : ''}</span>
                <span class="episode-btn-sub">${isCur ? '正在播放' : isOfflineReady ? '离线就绪' : prog ? formatTime(prog.position_sec) : `EP ${ep.number}`}</span>
                ${pct > 0 ? `<span class="episode-btn-bar" style="width:${pct}%"></span>` : ''}
              </button>
            `;
          })
          .join('')}
      </div>
    `;

    const pulseEpisodeButton = (origIdx) => {
      const targetBtn = sideBody.querySelector(`[data-side-ep="${origIdx}"]`);
      if (!targetBtn) return;
      targetBtn.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      targetBtn.classList.remove('is-jump-highlight');
      void targetBtn.offsetWidth;
      targetBtn.classList.add('is-jump-highlight');
    };

    sideBody.querySelector('#toggle-auto-next')?.addEventListener('change', (e) => {
      state.autoPlayNext = e.target.checked;
      api.updateSettings({ autoPlayNext: state.autoPlayNext }).catch(() => {});
    });

    sideBody.querySelector('#side-ep-order-btn')?.addEventListener('click', () => {
      state.sideEpOrder = order === 'desc' ? 'asc' : 'desc';
      const nextGroups = buildEpisodeGroups(eps, { pageSize: 40, order: state.sideEpOrder });
      state.sideEpGroupIdx = findGroupIndexForEpisode(nextGroups, curEpNum);
      renderEpisodesTab(eps, false);
    });

    sideBody.querySelector('#side-ep-locate-btn')?.addEventListener('click', () => {
      state.sideEpGroupIdx = findGroupIndexForEpisode(groups, curEpNum);
      renderEpisodesTab(eps, false);
      const curOrigIdx = eps.findIndex((x) => Number(x.number) === curEpNum);
      if (curOrigIdx >= 0) requestAnimationFrame(() => pulseEpisodeButton(curOrigIdx));
    });

    sideBody.querySelectorAll('#side-ep-group-tabs [data-ep-group]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.sideEpGroupIdx = Number(btn.getAttribute('data-ep-group') || 0);
        renderEpisodesTab(eps, false);
      });
    });

    const runSideJump = (playDirect = false) => {
      const input = sideBody.querySelector('#side-ep-jump-input');
      const query = input?.value || '';
      const found = findEpisodeByJumpQuery(eps, query);
      if (!found) {
        if (query.trim()) showToast(`未找到匹配「${query.trim()}」的剧集`);
        return;
      }
      if (playDirect) {
        ctx.streamFailover?.loadEpisodeStream(found.ep);
        return;
      }
      state.sideEpGroupIdx = findGroupIndexForEpisode(groups, found.ep.number);
      renderEpisodesTab(eps, false);
      requestAnimationFrame(() => pulseEpisodeButton(found.origIndex));
    };

    sideBody.querySelector('#side-ep-jump-btn')?.addEventListener('click', () => runSideJump(false));
    sideBody.querySelector('#side-ep-jump-input')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        runSideJump(e.shiftKey);
      }
    });

    sideBody.querySelectorAll('[data-side-ep]').forEach((btn) => {
      const ep = eps[Number(btn.getAttribute('data-side-ep'))];
      btn.addEventListener('click', () => {
        if (ep) ctx.streamFailover?.loadEpisodeStream(ep);
      });
      if (ep && Number(ep.number) !== curEpNum) {
        const scheduleSidePrefetch = () => {
          clearTimeout(hoverPrefetchTimer);
          hoverPrefetchTimer = setTimeout(() => {
            if (!state.isDestroyed && state.currentSourceId && ep.url) {
              api.prefetchEpisodeStream(state.currentSourceId, ep.url, { prewarmHls: true });
            }
          }, 180);
        };
        btn.addEventListener('mouseenter', scheduleSidePrefetch);
        btn.addEventListener('mouseleave', () => clearTimeout(hoverPrefetchTimer));
      }
    });
    if (tabChanged) {
      applyStagger(sideBody, '.episode-btn', { stepMs: 12, maxItems: 14, className: 'stagger-row' });
      requestAnimationFrame(() => {
        sideBody.querySelector('.episode-btn.active')?.scrollIntoView({ block: 'nearest' });
      });
    }
  }

  function renderSourcesTab() {
    const matches = session.allSourceMatches || [];
    sideBody.innerHTML = `
      <div class="failover-toggle-row">
        <label style="display:flex;align-items:center;gap:7px;font-size:12px;color:var(--text-primary);cursor:pointer">
          <input type="checkbox" id="toggle-auto-failover" ${state.autoFailoverEnabled ? 'checked' : ''} />
          <span>播放异常自动切线/换源</span>
        </label>
        <span class="tag ${state.autoFailoverEnabled ? 'tag-ok' : ''}" style="font-size:10.5px">${state.autoFailoverEnabled ? '容灾开启' : '手动'}</span>
      </div>

      ${
        state.currentBinding
          ? `<div class="smart-match-bar" style="padding:7px 10px;margin-bottom:12px;font-size:11.5px">
               <span>已记住：<strong>${escapeHtml(state.currentBinding.source_name || state.currentBinding.source_id)}</strong></span>
               <button type="button" class="btn btn-ghost btn-sm" id="player-clear-binding-btn" style="height:22px;padding:0 6px;font-size:11px">取消记忆</button>
             </div>`
          : ''
      }

      ${
        state.failoverState.log.length > 0
          ? `<div class="failover-log-box">
               <div class="failover-log-title">本集已自动跳过 ${state.failoverState.log.length} 条异常线路</div>
               ${state.failoverState.log
                 .slice(-4)
                 .map(
                   (item) =>
                     `<div class="failover-log-item">• ${escapeHtml(item.sourceName)} / ${escapeHtml(item.routeName)}：${escapeHtml(item.reason)}</div>`
                 )
                 .join('')}
             </div>`
          : ''
      }

      <div style="margin-bottom:16px">
        <div style="font-size:12px;color:var(--text-tertiary);margin-bottom:8px">当前源线路（切换保留秒数并记住选源）</div>
        <div style="display:flex;flex-direction:column;gap:6px">
          ${state.currentRoutes
            .map((r, idx) => {
              const rKey = makeRouteKey(state.currentSourceId, state.currentCandidateId, r.name);
              const failed = state.failoverState.failedKeys.has(rKey);
              return `
                <button class="pill-tab ${idx === state.currentRouteIndex ? 'active' : ''}" data-switch-route="${idx}" style="justify-content:space-between;width:100%">
                  <span style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(r.name)}</span>
                  <span style="display:inline-flex;align-items:center;gap:5px;flex-shrink:0">
                    ${failed ? `<span class="tag tag-err" style="padding:1px 5px;font-size:10px">本次异常</span>` : ''}
                    <span style="opacity:0.7" class="tabular">${r.episodes.length} 集</span>
                  </span>
                </button>`;
            })
            .join('')}
        </div>
      </div>

      <div style="margin-bottom:16px">
        <div style="font-size:12px;color:var(--text-tertiary);margin-bottom:8px">切换其他动漫源（按匹配度与优先级排序）</div>
        <div style="display:flex;flex-direction:column;gap:6px">
          ${
            matches.length === 0
              ? `<div style="font-size:12.5px;color:var(--text-tertiary)">暂无其他可用源</div>`
              : matches
                  .map((src, idx) => {
                    const pct = src.ok && src.items.length > 0 && typeof src.bestScore === 'number'
                      ? Math.round(src.bestScore * 100)
                      : null;
                    const scoreCls = pct !== null ? (pct >= 72 ? 'match-high' : pct >= 45 ? 'match-med' : 'match-low') : '';
                    return `
                      <button class="pill-tab ${src.sourceId === state.currentSourceId ? 'active' : ''}" data-switch-source="${idx}" ${!src.ok || src.items.length === 0 ? 'disabled' : ''} style="justify-content:space-between;width:100%">
                        <span style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(src.sourceName)}</span>
                        <span style="display:inline-flex;align-items:center;gap:5px;flex-shrink:0">
                          ${pct !== null ? `<span class="match-score-pill ${scoreCls} tabular">${pct}%</span>` : `<span style="opacity:0.7">${src.ok ? `${src.items.length} 条` : '不可用'}</span>`}
                        </span>
                      </button>`;
                  })
                  .join('')
          }
        </div>
      </div>

      ${
        state.currentStream?.note
          ? `<div class="banner banner-info" style="font-size:12px;padding:10px 12px;margin:0">${escapeHtml(state.currentStream.note)}</div>`
          : ''
      }
    `;

    sideBody.querySelector('#toggle-auto-failover')?.addEventListener('change', (e) => {
      state.autoFailoverEnabled = e.target.checked;
      api.updateSettings({ autoSourceFailover: state.autoFailoverEnabled }).catch(() => {});
      showToast(state.autoFailoverEnabled ? '已开启播放异常自动容灾切源' : '已关闭自动切源，异常时仅提示');
      renderSidePanel();
    });

    sideBody.querySelector('#player-clear-binding-btn')?.addEventListener('click', async () => {
      try {
        await api.deleteSourceBinding(animeId);
        state.currentBinding = null;
        session.binding = null;
        showToast('已取消本番选源记忆');
        renderSidePanel();
      } catch (err) {
        showToast(`操作失败：${err.message}`);
      }
    });

    sideBody.querySelectorAll('[data-switch-route]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const newIdx = Number(btn.getAttribute('data-switch-route'));
        if (
          newIdx === state.currentRouteIndex &&
          !state.failoverState.failedKeys.has(
            makeRouteKey(state.currentSourceId, state.currentCandidateId, state.currentRoutes[newIdx]?.name)
          )
        ) {
          return;
        }
        const keepTime = video.currentTime || 0;
        state.currentRouteIndex = newIdx;
        session.routeIndex = newIdx;
        const nextRouteName = state.currentRoutes[newIdx]?.name || '';
        ctx.streamFailover?.persistStickySourceBinding(
          state.currentSourceId,
          state.currentSourceName,
          state.currentCandidateId,
          state.currentCandidateTitle,
          nextRouteName
        );
        const newEps = state.currentRoutes[newIdx]?.episodes || [];
        const matchedEp = newEps.find((e) => Number(e.number) === Number(state.currentEpisode?.number)) || newEps[0];
        if (matchedEp) {
          ctx.streamFailover?.loadEpisodeStream(matchedEp, { preserveTime: keepTime, isAutoFailover: false });
        }
      });
    });

    sideBody.querySelectorAll('[data-switch-source]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const src = matches[Number(btn.getAttribute('data-switch-source'))];
        if (!src || !src.items.length) return;
        if (src.sourceId === state.currentSourceId && state.currentStream) return;
        const keepTime = video.currentTime || 0;
        try {
          const cand = src.items[0];
          const routes = await ctx.streamFailover.ensureRoutesForCandidate(src.sourceId, cand);
          if (!routes.length) {
            showToast('该源未解析出线路');
            return;
          }
          state.currentSourceId = src.sourceId;
          state.currentSourceName = src.sourceName;
          state.currentCandidateId = String(cand.id || '');
          state.currentCandidateTitle = cand.title || '';
          state.currentRoutes = routes;
          state.currentRouteIndex = 0;
          session.sourceId = state.currentSourceId;
          session.sourceName = state.currentSourceName;
          session.candidateId = state.currentCandidateId;
          session.candidateTitle = state.currentCandidateTitle;
          session.routes = state.currentRoutes;
          session.routeIndex = 0;
          ctx.streamFailover?.persistStickySourceBinding(
            state.currentSourceId,
            state.currentSourceName,
            state.currentCandidateId,
            state.currentCandidateTitle,
            routes[0]?.name || ''
          );
          const matchedEp =
            routes[0].episodes.find((e) => Number(e.number) === Number(state.currentEpisode?.number)) || routes[0].episodes[0];
          if (matchedEp) {
            ctx.streamFailover?.loadEpisodeStream(matchedEp, { preserveTime: keepTime, isAutoFailover: false });
          }
        } catch (err) {
          showToast(`切源失败：${err.message}`);
        }
      });
    });
  }

  function renderDanmakuTab() {
    const list = danmakuEngine ? danmakuEngine.getProcessedComments() : state.danmakuData.comments || [];
    const stats = danmakuEngine
      ? danmakuEngine.getStats()
      : { rawCount: list.length, shieldedCount: 0, sourceHiddenCount: 0, mergedRemovedCount: 0 };
    const dmkSource = state.danmakuData.source || 'none';
    const dmkBadgeClass =
      ['bilibili', 'animeko', 'tencent', 'iqiyi', 'gamer', 'dandanplay'].includes(dmkSource)
        ? 'tag-ok'
        : dmkSource === 'local-xml'
          ? 'tag-blue'
          : dmkSource === 'demo'
            ? 'tag-gold'
            : '';
    const dmkBadgeLabel =
      dmkSource === 'bilibili'
        ? 'B站公开弹幕'
        : dmkSource === 'animeko'
          ? 'Animeko 大陆公益库'
          : dmkSource === 'tencent'
            ? '腾讯视频'
            : dmkSource === 'iqiyi'
              ? '爱奇艺'
              : dmkSource === 'gamer'
                ? '巴哈姆特动画疯'
                : dmkSource === 'dandanplay'
                  ? '弹弹play 聚合'
                  : dmkSource === 'local-xml'
                    ? '本地 XML 弹幕'
                    : dmkSource === 'demo'
                      ? '演示弹幕模式'
                      : '未匹配到弹幕';

    const statsParts = [];
    if (stats.mergedRemovedCount > 0) statsParts.push(`合并 -${stats.mergedRemovedCount}`);
    if (stats.shieldedCount > 0) statsParts.push(`屏蔽 -${stats.shieldedCount}`);
    if (stats.sourceHiddenCount > 0) statsParts.push(`来源过滤 -${stats.sourceHiddenCount}`);

    const diagItems = Array.isArray(state.danmakuData.diagnostics) ? state.danmakuData.diagnostics : [];
    const showDiagBox = diagItems.length > 0 && (!state.danmakuData.matched || list.length === 0);

    sideBody.innerHTML = `
      <div style="display:flex;flex-direction:column;gap:10px;margin-bottom:14px">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:6px">
          <span class="tag ${dmkBadgeClass}">${dmkBadgeLabel}</span>
          <span style="font-size:12px;color:var(--text-tertiary)" class="tabular">${list.length} 条${statsParts.length ? ` · ${statsParts.join(' · ')}` : ''}</span>
        </div>

        <div style="display:flex;gap:6px">
          <button type="button" class="btn btn-sm" id="dmk-send-test-btn" style="flex:1" title="在画面上发射测试弹幕，立即验证 Canvas 渲染是否正常">发测试弹幕</button>
          <button type="button" class="btn btn-sm" id="dmk-rematch-btn" style="flex:1" title="重新从 B站 / Animeko / 腾讯 / 爱奇艺 / 巴哈自动匹配本集弹幕">重新匹配</button>
        </div>

        ${
          state.danmakuData.matched && (state.danmakuData.animeTitle || state.danmakuData.episodeTitle)
            ? `<div style="font-size:12px;color:var(--text-secondary);line-height:1.45;word-break:break-word">
                 ${escapeHtml(state.danmakuData.animeTitle || '')}${state.danmakuData.episodeTitle ? ` · ${escapeHtml(state.danmakuData.episodeTitle)}` : ''}
               </div>`
            : ''
        }

        ${
          state.danmakuData.seriesBinding
            ? `<div style="display:flex;align-items:center;justify-content:space-between;gap:6px;padding:6px 8px;border-radius:8px;background:rgba(10,132,255,0.1);border:1px solid rgba(10,132,255,0.28);font-size:11.5px">
                 <span style="color:var(--accent-text);overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="切集时自动沿用此弹幕源">
                   跨集固定：${escapeHtml(state.danmakuData.seriesBinding.anime_title || state.danmakuData.seriesBinding.remote_anime_id)}
                 </span>
                 <button type="button" class="btn btn-ghost btn-sm" id="dmk-clear-series-btn" style="height:22px;padding:0 6px;font-size:11px;flex-shrink:0">取消</button>
               </div>`
            : ''
        }

        ${
          showDiagBox
            ? `<div class="dmk-diag-list" id="dmk-diag-list">
                 <div style="font-size:11px;color:var(--text-tertiary);margin-bottom:2px">自动匹配诊断日志</div>
                 ${diagItems
                   .map(
                     (d) => `
                   <div class="dmk-diag-row">
                     <span class="${d.ok ? 'dmk-diag-ok' : 'dmk-diag-fail'}">${escapeHtml(d.label || d.provider)}</span>
                     <span style="text-align:right;word-break:break-word">${escapeHtml(d.detail || (d.ok ? `${d.count} 条` : '未命中'))}</span>
                   </div>`
                   )
                   .join('')}
               </div>`
            : !state.danmakuData.matched && dmkSource === 'none'
              ? `<div style="font-size:12px;color:var(--text-secondary);background:rgba(255,255,255,0.035);padding:8px 10px;border-radius:8px;line-height:1.5">
                   ${escapeHtml(state.danmakuData.error || '未自动匹配到弹幕库，可在下方搜番选集或粘贴 B站/bgm.tv/腾讯/爱奇艺链接直载。')}
                 </div>`
              : ''
        }

        <div>
          <form id="dmk-manual-search-form" style="display:flex;gap:6px">
            <input type="text" id="dmk-search-input" class="input" style="flex:1;height:30px;font-size:12px" value="${escapeHtml(animeTitle)}" placeholder="搜番选集（B站 / Animeko / 腾讯 / 爱奇艺）…" />
            <button type="submit" class="btn btn-sm">搜索</button>
          </form>
          ${
            state.danmakuSearchHistory.length > 0
              ? `<div class="dmk-chip-row" id="dmk-history-chips" style="margin-top:6px">
                   ${state.danmakuSearchHistory
                     .map(
                       (kw) => `
                       <span class="dmk-chip" data-dmk-hist="${escapeHtml(kw)}">
                         <span>${escapeHtml(kw)}</span>
                         <span class="dmk-chip-x" data-dmk-hist-del="${escapeHtml(kw)}" title="删除记录">×</span>
                       </span>`
                     )
                     .join('')}
                 </div>`
              : ''
          }
          <div id="dmk-search-results"></div>
        </div>

        <form id="dmk-bili-link-form" style="display:flex;gap:6px">
          <input type="text" id="dmk-bili-link-input" class="input" style="flex:1;height:30px;font-size:12px" placeholder="粘贴 B站 / bgm.tv / 腾讯 / 爱奇艺 / 巴哈链接…" />
          <button type="submit" class="btn btn-sm" id="dmk-bili-link-btn">直载</button>
        </form>

        <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;font-size:12px;color:var(--text-secondary)">
          <span>偏移 <strong class="tabular" id="dmk-offset-label">${dmkConfig.offsetSec > 0 ? '+' : ''}${dmkConfig.offsetSec.toFixed(1)}s</strong></span>
          <div style="display:flex;gap:3px">
            <button class="btn btn-sm" style="padding:0 6px" data-dmk-shift="-5">-5s</button>
            <button class="btn btn-sm" style="padding:0 6px" data-dmk-shift="-1">-1s</button>
            <button class="btn btn-sm" style="padding:0 6px" data-dmk-shift="0">0</button>
            <button class="btn btn-sm" style="padding:0 6px" data-dmk-shift="1">+1s</button>
            <button class="btn btn-sm" style="padding:0 6px" data-dmk-shift="5">+5s</button>
          </div>
        </div>

        <!-- Kazumi Keyword / Regex Shield Rules -->
        <div>
          <form id="dmk-shield-form" style="display:flex;gap:6px">
            <input type="text" id="dmk-shield-input" class="input" style="flex:1;height:30px;font-size:12px" placeholder="添加屏蔽词或 /正则/…" />
            <button type="submit" class="btn btn-sm">屏蔽</button>
          </form>
          ${
            dmkConfig.shieldRules.length > 0
              ? `<div class="dmk-chip-row" style="margin-top:6px">
                   ${dmkConfig.shieldRules
                     .slice(0, 12)
                     .map(
                       (r) => `
                       <span class="dmk-chip" title="点击 × 移除屏蔽规则">
                         <span>${escapeHtml(r)}</span>
                         <span class="dmk-chip-x" data-dmk-shield-del="${escapeHtml(r)}">×</span>
                       </span>`
                     )
                     .join('')}
                 </div>`
              : ''
          }
        </div>

        <label class="btn btn-sm" style="width:100%;cursor:pointer">
          导入本地 B站/弹弹 XML 弹幕文件
          <input type="file" id="dmk-xml-file-input" accept=".xml" style="display:none" />
        </label>
      </div>

      <div style="border-top:1px solid var(--border-hairline);padding-top:10px">
        <div style="font-size:11.5px;color:var(--text-tertiary);margin-bottom:6px">弹幕列表（点击跳转 · 悬停可一键屏蔽）</div>
        <div style="display:flex;flex-direction:column;gap:2px">
          ${
            list.length === 0
              ? `<div style="font-size:12px;color:var(--text-tertiary);padding:8px 0">暂无弹幕，试试上方搜索或粘贴 B站/bgm.tv/腾讯/爱奇艺链接</div>`
              : list
                  .slice(0, 180)
                  .map(
                    (c) => `
              <div class="danmaku-list-item" data-jump-sec="${c.time}">
                <span class="danmaku-list-time">${formatTime(c.time)}</span>
                <span class="danmaku-list-text">${escapeHtml(c.text)}${c.count > 1 ? `<span class="dmk-list-badge">×${c.count}</span>` : ''}</span>
                <button type="button" class="dmk-list-shield-btn" data-quick-shield="${escapeHtml(c.text)}" title="屏蔽该弹幕文本">屏</button>
              </div>`
                  )
                  .join('')
          }
        </div>
      </div>
    `;

    sideBody.querySelector('#dmk-send-test-btn')?.addEventListener('click', () => {
      if (!dmkConfig.enabled) {
        dmkConfig.enabled = true;
        danmakuEngine?.updateConfig({ enabled: true });
        ctrlDmkToggle.classList.add('active');
        api.updateSettings({ danmakuEnabled: true }).catch(() => {});
        updateDanmakuStatusPill();
      }
      danmakuEngine?.resize();
      danmakuEngine?.sendLocal('Animer 弹幕画布渲染正常 ✓', { mode: 'top', color: '#3b9eff' });
      danmakuEngine?.sendLocal('Animer 滚动弹幕测试 23333', { mode: 'scroll', color: '#ffffff' });
      showToast('已发射测试弹幕到视频画布上（顶部固定 + 滚动）');
    });

    sideBody.querySelector('#dmk-rematch-btn')?.addEventListener('click', async () => {
      showToast('正在重新匹配弹幕库…');
      await loadDanmakuForCurrentEpisode();
    });

    sideBody.querySelector('#dmk-clear-series-btn')?.addEventListener('click', async () => {
      try {
        await api.clearDanmakuSeriesBinding(animeId);
        showToast('已取消跨集固定，正在重新自动匹配弹幕…');
        await loadDanmakuForCurrentEpisode();
      } catch (err) {
        showToast(`重置失败：${err.message}`);
      }
    });

    sideBody.querySelectorAll('[data-jump-sec]').forEach((row) => {
      row.addEventListener('click', (e) => {
        if (e.target.closest('[data-quick-shield]')) return;
        const sec = Number(row.getAttribute('data-jump-sec') || 0);
        if (Number.isFinite(sec)) {
          video.currentTime = sec;
          ctx.controls?.updateTimeUI();
        }
      });
    });

    sideBody.querySelectorAll('[data-quick-shield]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const txt = btn.getAttribute('data-quick-shield') || '';
        if (addShieldRule(txt)) {
          showToast(`已屏蔽：「${txt.slice(0, 20)}」`);
        }
      });
    });

    sideBody.querySelector('#dmk-shield-form')?.addEventListener('submit', (e) => {
      e.preventDefault();
      const input = sideBody.querySelector('#dmk-shield-input');
      const val = input.value.trim();
      if (!val) return;
      if (addShieldRule(val)) {
        showToast(`已添加屏蔽规则：${val}`);
      }
    });

    sideBody.querySelectorAll('[data-dmk-shield-del]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        removeShieldRule(btn.getAttribute('data-dmk-shield-del'));
      });
    });

    sideBody.querySelectorAll('[data-dmk-shift]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const delta = Number(btn.getAttribute('data-dmk-shift'));
        dmkConfig.offsetSec = delta === 0 ? 0 : Number((dmkConfig.offsetSec + delta).toFixed(1));
        danmakuEngine?.updateConfig({ offsetSec: dmkConfig.offsetSec });
        const lbl = sideBody.querySelector('#dmk-offset-label');
        if (lbl) lbl.textContent = `${dmkConfig.offsetSec > 0 ? '+' : ''}${dmkConfig.offsetSec.toFixed(1)}s`;
      });
    });

    sideBody.querySelector('#dmk-xml-file-input')?.addEventListener('change', async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      try {
        const xmlText = await file.text();
        const parsed = await api.parseXmlDanmaku(xmlText);
        state.danmakuData = { ...state.danmakuData, matched: false, source: 'local-xml', count: parsed.count, comments: parsed.comments };
        danmakuEngine?.setComments(parsed.comments);
        syncDanmakuTabCount();
        showToast(`已导入本地 XML 弹幕 ${parsed.count} 条`);
        renderSidePanel();
      } catch (err) {
        showToast(`XML 弹幕解析失败：${err.message}`);
      }
    });

    sideBody.querySelector('#dmk-bili-link-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const inputEl = sideBody.querySelector('#dmk-bili-link-input');
      const submitBtn = sideBody.querySelector('#dmk-bili-link-btn');
      const raw = inputEl.value.trim();
      if (!raw) return;
      submitBtn.disabled = true;
      submitBtn.textContent = '加载中…';
      try {
        const loaded = await api.loadDanmakuFromBilibili(raw, state.currentEpisode?.number || 1);
        const loadedProvider = loaded.provider || loaded.source || 'bilibili';
        const loadedEpId = loaded.episodeId || loaded.cid || loaded.vid || loaded.tvid || loaded.sn;
        const loadedRemoteAnimeId = loaded.remoteAnimeId || loaded.seasonId || undefined;
        let seriesBinding = state.danmakuData.seriesBinding || null;
        if (animeId && state.currentEpisode && loadedEpId) {
          const bindRes = await api
            .bindDanmaku({
              animeId,
              episodeNumber: state.currentEpisode.number,
              dandanEpisodeId: loadedEpId,
              episodeKey: String(loadedEpId),
              provider: loadedProvider,
              remoteAnimeId: loadedRemoteAnimeId,
              animeTitle: loaded.animeTitle,
              episodeTitle: loaded.episodeTitle,
              offsetSec: dmkConfig.offsetSec,
            })
            .catch(() => null);
          if (bindRes?.seriesBinding) seriesBinding = bindRes.seriesBinding;
        }
        state.danmakuData = {
          matched: true,
          source: loadedProvider,
          episodeId: loadedEpId,
          animeTitle: loaded.animeTitle,
          episodeTitle: loaded.episodeTitle,
          count: loaded.count,
          comments: loaded.comments,
          seriesBinding,
          diagnostics: [],
        };
        danmakuEngine?.setComments(loaded.comments || []);
        syncDanmakuTabCount();
        const label = getDanmakuSourceShortLabel(loadedProvider) || '直链';
        showToast(
          loadedRemoteAnimeId
            ? `已直载 ${label}弹幕 ${loaded.count} 条并跨集固定本季`
            : `已直载 ${label}弹幕 ${loaded.count} 条并记住该集绑定`
        );
        renderSidePanel();
      } catch (err) {
        showToast(`直载弹幕失败：${err.message}`, { duration: 4500 });
        submitBtn.disabled = false;
        submitBtn.textContent = '直载';
      }
    });

    // Helper for Kazumi 2-step search (Anime/Season list -> expandable Episode picker + sticky series bind)
    const runManualDanmakuSearch = async (keyword) => {
      const q = String(keyword || '').trim();
      const box = sideBody.querySelector('#dmk-search-results');
      if (!q || !box) return;
      addDanmakuSearchHistory(q);
      box.style.marginTop = '6px';
      box.innerHTML = `<div style="font-size:12px;color:var(--text-tertiary)">正在查询 B站 / Animeko / 腾讯 / 爱奇艺 弹幕库…</div>`;
      try {
        const res = await api.searchDanmaku(q, '');
        const seasons = res.animes || [];
        if (seasons.length === 0) {
          const errHint = res.errors?.length ? `（${escapeHtml(res.errors.join('；'))}）` : '';
          box.innerHTML = `<div style="font-size:12px;color:var(--text-tertiary)">未搜索到匹配弹幕库${errHint}</div>`;
          return;
        }
        box.innerHTML = seasons
          .slice(0, 10)
          .map((s, idx) => {
            const pTagCls =
              s.provider === 'bilibili' || s.provider === 'tencent'
                ? 'tag-blue'
                : s.provider === 'gamer'
                  ? 'tag-gold'
                  : 'tag-ok';
            const pTagTxt =
              s.provider === 'bilibili'
                ? 'B站'
                : s.provider === 'animeko'
                  ? 'Animeko'
                  : s.provider === 'tencent'
                    ? '腾讯'
                    : s.provider === 'iqiyi'
                      ? '爱奇艺'
                      : s.provider === 'gamer'
                        ? '巴哈'
                        : '弹弹';
            return `
            <div class="dmk-season-card" data-season-idx="${idx}">
              <button type="button" class="dmk-season-head" data-season-toggle="${idx}">
                <span class="tag ${pTagCls}" style="font-size:10px;padding:1px 5px;flex-shrink:0">${pTagTxt}</span>
                <span style="flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(s.animeTitle)}</span>
                <span style="font-size:11px;color:var(--text-tertiary);flex-shrink:0" class="tabular">${(s.episodes || []).length} 集 ▾</span>
              </button>
              <div class="dmk-season-eps ${idx === 0 ? '' : 'hidden'}" data-season-eps="${idx}"></div>
            </div>`;
          })
          .join('');

        const renderSeasonEpisodes = async (idx) => {
          const season = seasons[idx];
          const epBox = box.querySelector(`[data-season-eps="${idx}"]`);
          if (!season || !epBox) return;
          let eps = season.episodes || [];
          if (eps.length <= 1 && season.animeId) {
            epBox.innerHTML = `<div style="font-size:11.5px;color:var(--text-tertiary)">加载完整分集目录…</div>`;
            try {
              const full = await api.getDanmakuAnimeEpisodes(season.animeId, season.provider || 'dandanplay');
              if (full?.episodes?.length) eps = full.episodes;
            } catch {
              // keep existing eps
            }
          }
          const curEpNum = Number(state.currentEpisode?.number || 1);
          epBox.innerHTML = eps
            .slice(0, 48)
            .map((ep, epIdx) => {
              const epNum = Number(ep.number || epIdx + 1);
              const isMatch = epNum === curEpNum;
              const rawTargetId = ep.episodeId || ep.cid || ep.vid || ep.tvid || ep.sn || '';
              return `
                <button type="button" class="pill-tab ${isMatch ? 'active' : ''}" style="width:100%;justify-content:flex-start;font-size:11.5px;padding:4px 8px;text-align:left"
                  data-bind-dmk="${escapeHtml(String(rawTargetId))}"
                  data-bind-provider="${escapeHtml(ep.provider || season.provider || 'dandanplay')}"
                  data-bind-anime-id="${escapeHtml(String(season.animeId || season.seasonId || ''))}"
                  data-bind-anime="${escapeHtml(season.animeTitle)}"
                  data-bind-ep="${escapeHtml(ep.episodeTitle)}"
                  data-bind-ep-num="${epNum}">
                  <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(ep.episodeTitle)}</span>
                </button>`;
            })
            .join('');

          epBox.querySelectorAll('[data-bind-dmk]').forEach((b) => {
            b.addEventListener('click', async () => {
              const rawEpId = String(b.getAttribute('data-bind-dmk') || '').trim();
              const provider = b.getAttribute('data-bind-provider') || 'dandanplay';
              const epId =
                /^\d+$/.test(rawEpId) && ['bilibili', 'animeko', 'gamer', 'dandanplay'].includes(provider)
                  ? Number(rawEpId)
                  : rawEpId;
              const remoteAnimeId = b.getAttribute('data-bind-anime-id') || '';
              const aTitle = b.getAttribute('data-bind-anime');
              const eTitle = b.getAttribute('data-bind-ep');
              const chosenEpNum = Number(b.getAttribute('data-bind-ep-num') || curEpNum);
              const episodeOffset = chosenEpNum - curEpNum;
              try {
                const loaded = await api.getDanmakuComments(epId, provider);
                const bindRes = await api.bindDanmaku({
                  animeId,
                  episodeNumber: curEpNum,
                  dandanEpisodeId: epId,
                  episodeKey: rawEpId,
                  provider,
                  remoteAnimeId: remoteAnimeId || undefined,
                  episodeOffset,
                  animeTitle: aTitle,
                  episodeTitle: eTitle,
                  offsetSec: dmkConfig.offsetSec,
                });
                state.danmakuData = {
                  matched: true,
                  source: provider,
                  episodeId: epId,
                  animeTitle: aTitle,
                  episodeTitle: eTitle,
                  count: loaded.count,
                  comments: loaded.comments,
                  seriesBinding: bindRes?.seriesBinding || state.danmakuData.seriesBinding || null,
                };
                danmakuEngine?.setComments(loaded.comments);
                syncDanmakuTabCount();
                showToast(`已绑定并跨集固定「${aTitle}」(${loaded.count} 条)`);
                renderSidePanel();
              } catch (err) {
                showToast(`弹幕加载失败：${err.message}`);
              }
            });
          });
        };

        await renderSeasonEpisodes(0);

        box.querySelectorAll('[data-season-toggle]').forEach((btn) => {
          btn.addEventListener('click', async () => {
            const idx = Number(btn.getAttribute('data-season-toggle'));
            const epBox = box.querySelector(`[data-season-eps="${idx}"]`);
            if (!epBox) return;
            const willOpen = epBox.classList.contains('hidden');
            epBox.classList.toggle('hidden', !willOpen);
            if (willOpen && !epBox.innerHTML.trim()) {
              await renderSeasonEpisodes(idx);
            }
          });
        });
      } catch (err) {
        box.innerHTML = `<div style="font-size:12px;color:#ff6961">${escapeHtml(err.message)}</div>`;
      }
    };

    sideBody.querySelector('#dmk-manual-search-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const q = sideBody.querySelector('#dmk-search-input').value.trim();
      await runManualDanmakuSearch(q);
    });

    sideBody.querySelectorAll('[data-dmk-hist]').forEach((chip) => {
      chip.addEventListener('click', (e) => {
        const del = e.target.closest('[data-dmk-hist-del]');
        if (del) {
          e.stopPropagation();
          const kw = del.getAttribute('data-dmk-hist-del');
          state.danmakuSearchHistory = state.danmakuSearchHistory.filter((x) => x !== kw);
          api.updateSettings({ danmakuSearchHistory: state.danmakuSearchHistory }).catch(() => {});
          renderSidePanel();
          return;
        }
        const kw = chip.getAttribute('data-dmk-hist');
        const input = sideBody.querySelector('#dmk-search-input');
        if (input) input.value = kw;
        runManualDanmakuSearch(kw);
      });
    });
  }

  function renderSidePanel() {
    const eps = state.currentRoutes[state.currentRouteIndex]?.episodes || [];
    const tabChanged = state.activeSideTab !== state.lastRenderedSideTab;
    state.lastRenderedSideTab = state.activeSideTab;
    if (tabChanged) {
      replayAnimation(sideBody, 'side-panel-reveal');
    }

    if (state.activeSideTab === 'episodes') {
      renderEpisodesTab(eps, tabChanged);
      return;
    }

    if (state.activeSideTab === 'sources') {
      renderSourcesTab();
      return;
    }

    renderDanmakuTab();
  }

  // Side panel tab switching
  container.querySelectorAll('#player-side-tabs .side-tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.activeSideTab = btn.getAttribute('data-side');
      container.querySelectorAll('#player-side-tabs .side-tab-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      sideTabsIndicator.sync(true);
      renderSidePanel();
    });
  });

  function destroy() {
    clearTimeout(hoverPrefetchTimer);
    hoverPrefetchTimer = null;
    sideTabsIndicator.destroy();
  }

  return {
    renderSidePanel,
    openDanmakuSideTab,
    openSourcesSideTab,
    updateDanmakuStatusPill,
    syncDanmakuTabCount,
    toggleDanmaku,
    addDanmakuSearchHistory,
    addShieldRule,
    removeShieldRule,
    loadDanmakuForCurrentEpisode,
    destroy,
  };
}
