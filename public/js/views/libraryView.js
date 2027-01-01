import { api, escapeHtml, formatRelativeTime, formatTime } from '../api.js';
import { icon } from '../components/icons.js';
import { applyStagger, enhanceImageFade, initSlidingIndicator } from '../components/motion.js';
import { showToast } from '../components/toast.js';
import { renderAnimeCard } from './scheduleView.js';

const WEEKDAY_SHORT = {
  1: '周一放送',
  2: '周二放送',
  3: '周三放送',
  4: '周四放送',
  5: '周五放送',
  6: '周六放送',
  7: '周日放送',
};

function getTodayWeekdayId() {
  const day = new Date().getDay();
  return day === 0 ? 7 : day;
}

export async function renderLibraryView(container, app, params = {}) {
  let activeTab = params.tab || 'favorites';
  let statusFilter = params.status || 'all';
  let favSort = app.state.libraryFavSort || 'recent_watch';

  container.innerHTML = `
    <div class="page-container">
      <div class="page-header">
        <div>
          <h1 class="page-title">我的追番</h1>
          <p class="page-subtitle">自动同步观看进度与当日更新提醒，点击海报播放键即可一键续播</p>
        </div>
        <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
          <button class="btn btn-sm" id="library-bgm-sync-btn" title="与 Bangumi 账号双向同步收藏与点格子进度">
            ${icon('sync')} <span>同步 Bangumi</span>
          </button>
          <div class="segmented" id="library-main-tabs">
            <button class="segmented-btn ${activeTab === 'favorites' ? 'active' : ''}" data-tab="favorites">追番收藏</button>
            <button class="segmented-btn ${activeTab === 'history' ? 'active' : ''}" data-tab="history">观看历史</button>
          </div>
        </div>
      </div>

      <div id="library-content-slot"></div>
    </div>
  `;

  const slot = container.querySelector('#library-content-slot');
  const navToken = app.navSeq;
  const isCurrent = () => (typeof app.isNavCurrent === 'function' ? app.isNavCurrent(navToken) : true);
  let prefetchTimer = null;

  function schedulePrefetch(animeId) {
    clearTimeout(prefetchTimer);
    if (!animeId) return;
    prefetchTimer = setTimeout(() => api.prefetchSubject(animeId), 120);
  }

  async function renderFavorites() {
    const [allFavRes, histRes, calRes] = await Promise.all([
      api.listFavorites('all'),
      api.listHistory(120, true).catch(() => ({ items: [] })),
      api.getCalendar(false).catch(() => null),
    ]);
    if (!isCurrent()) return;

    const allFavs = allFavRes.items || [];
    const progressByAnimeId = new Map();
    for (const h of histRes.items || []) {
      progressByAnimeId.set(String(h.anime_id), h);
    }

    const todayId = getTodayWeekdayId();
    const todayAiringSet = new Set();
    const weekdayByAnimeId = new Map();
    for (const day of calRes?.days || []) {
      const wid = Number(day.weekday?.id || 0);
      for (const it of day.items || []) {
        const aid = String(it.id);
        if (wid === todayId) todayAiringSet.add(aid);
        if (WEEKDAY_SHORT[wid]) weekdayByAnimeId.set(aid, WEEKDAY_SHORT[wid]);
      }
    }

    const todayCount = allFavs.filter(
      (f) => todayAiringSet.has(String(f.anime_id)) && (f.status === 'watching' || f.status === 'plan')
    ).length;

    let items =
      statusFilter === 'today'
        ? allFavs.filter((f) => todayAiringSet.has(String(f.anime_id)) && (f.status === 'watching' || f.status === 'plan'))
        : statusFilter === 'all'
          ? [...allFavs]
          : allFavs.filter((f) => f.status === statusFilter);

    if (favSort === 'recent_watch') {
      items.sort((a, b) => {
        const pa = progressByAnimeId.get(String(a.anime_id));
        const pb = progressByAnimeId.get(String(b.anime_id));
        const ta = Math.max(Number(pa?.updated_at || 0), Number(a.updated_at || 0));
        const tb = Math.max(Number(pb?.updated_at || 0), Number(b.updated_at || 0));
        return tb - ta;
      });
    } else if (favSort === 'score') {
      items.sort((a, b) => Number(b.score || 0) - Number(a.score || 0) || Number(b.updated_at || 0) - Number(a.updated_at || 0));
    } else {
      items.sort((a, b) => Number(b.updated_at || 0) - Number(a.updated_at || 0));
    }

    api.rememberSubjectPreviews(items);

    const statusTabs = [
      ['all', '全部'],
      ...(todayCount > 0 ? [['today', `今日更新 (${todayCount})`]] : []),
      ['watching', '在看'],
      ['plan', '想看'],
      ['completed', '看过'],
      ['dropped', '搁置'],
    ];

    slot.innerHTML = `
      <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px;margin-bottom:18px">
        <div class="source-tabs" style="margin:0" id="fav-status-pills">
          ${statusTabs
            .map(
              ([k, label]) =>
                `<button class="pill-tab ${statusFilter === k ? 'active' : ''}" data-status="${k}">${escapeHtml(label)}</button>`
            )
            .join('')}
        </div>
        <div style="display:flex;align-items:center;gap:10px">
          <select id="fav-sort-select" class="select" style="height:30px;font-size:12.5px" aria-label="追番排序">
            <option value="recent_watch" ${favSort === 'recent_watch' ? 'selected' : ''}>按最近观看</option>
            <option value="recent_fav" ${favSort === 'recent_fav' ? 'selected' : ''}>按最近收藏</option>
            <option value="score" ${favSort === 'score' ? 'selected' : ''}>按评分优先</option>
          </select>
          <span style="font-size:12.5px;color:var(--text-tertiary)" class="tabular">共 ${items.length} 部</span>
        </div>
      </div>

      ${
        items.length === 0
          ? `<div class="empty-state">
               <div class="empty-state-title">${statusFilter === 'today' ? '今日暂无更新中的追番' : '追番列表为空'}</div>
               <div>前往「今日放送」或「搜索发现」，点击「+ 追番」或在详情页加入追番列表</div>
             </div>`
          : `<div class="anime-grid">
               ${items
                 .map((f) => {
                   const aid = String(f.anime_id);
                   const prog = progressByAnimeId.get(aid) || null;
                   const isToday = todayAiringSet.has(aid);
                   const wdText = weekdayByAnimeId.get(aid) || '';
                   let subText = '';
                   if (prog) {
                     const pct =
                       prog.duration_sec > 0
                         ? Math.min(100, Math.round((prog.position_sec / prog.duration_sec) * 100))
                         : 0;
                     const epPart = f.total_eps ? `第 ${prog.episode_number}/${f.total_eps} 话` : `第 ${prog.episode_number} 话`;
                     subText = pct > 0 ? `${epPart} · ${pct}% · ${formatRelativeTime(prog.updated_at)}` : `${epPart} · ${formatRelativeTime(prog.updated_at)}`;
                   } else if (wdText) {
                     subText = f.total_eps ? `${wdText} · 共 ${f.total_eps} 话` : wdText;
                   } else {
                     subText = `${f.total_eps ? `${f.total_eps} 话 · ` : ''}${formatRelativeTime(f.updated_at)}`;
                   }
                   return renderAnimeCard(
                     {
                       id: aid,
                       title: f.title,
                       titleCn: f.title_cn || f.title,
                       cover: f.cover,
                       score: f.score,
                       totalEpisodes: f.total_eps,
                       airDate: f.air_date,
                     },
                     {
                       fav: f,
                       progress: prog,
                       isAiringToday: isToday,
                       showQuickResume: true,
                       customSub: subText,
                     }
                   );
                 })
                 .join('')}
             </div>`
      }
    `;

    slot.querySelectorAll('#fav-status-pills .pill-tab').forEach((btn) => {
      btn.addEventListener('click', () => {
        statusFilter = btn.getAttribute('data-status');
        renderFavorites();
      });
    });

    slot.querySelector('#fav-sort-select')?.addEventListener('change', (e) => {
      favSort = e.target.value || 'recent_watch';
      app.state.libraryFavSort = favSort;
      renderFavorites();
    });

    slot.querySelectorAll('[data-quick-resume-id]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        app.navigate('player', {
          id: btn.getAttribute('data-quick-resume-id'),
          ep: Number(btn.getAttribute('data-quick-resume-ep') || 1),
          sourceId: btn.getAttribute('data-quick-resume-src') || '',
          routeName: btn.getAttribute('data-quick-resume-route') || '',
        });
      });
    });

    slot.querySelectorAll('.anime-card').forEach((card) => {
      const id = card.getAttribute('data-anime-id');
      card.addEventListener('click', () => app.navigate('detail', { id }));
      card.addEventListener('pointerenter', () => schedulePrefetch(id));
      card.addEventListener('focusin', () => schedulePrefetch(id));
    });
    applyStagger(slot, '.anime-card', { stepMs: 24, maxItems: 12 });
    enhanceImageFade(slot, '.anime-poster');
  }

  async function renderHistory() {
    const { items } = await api.listHistory(80, false);
    if (!isCurrent()) return;
    api.rememberSubjectPreviews(items);
    slot.innerHTML = `
      <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:16px">
        <span style="font-size:13px;color:var(--text-secondary)">最近 ${items.length} 条播放记录</span>
        ${items.length > 0 ? `<button class="btn btn-danger btn-sm" id="clear-all-history-btn">${icon('trash')} 清空历史</button>` : ''}
      </div>

      ${
        items.length === 0
          ? `<div class="empty-state">
               <div class="empty-state-title">暂无观看历史</div>
               <div>开始播放任意番剧后，将自动记录精确到秒的断点进度</div>
             </div>`
          : `<div class="history-list">
               ${items
                 .map((h) => {
                   const pct = h.duration_sec > 0 ? Math.min(100, Math.round((h.position_sec / h.duration_sec) * 100)) : 0;
                   const title = h.anime_title_cn || h.anime_title || `番剧 #${h.anime_id}`;
                   return `
                     <div class="history-item">
                       <div class="continue-thumb-wrap" style="cursor:pointer" data-open-detail="${escapeHtml(h.anime_id)}">
                         <img class="continue-thumb" src="${escapeHtml(h.cover || '/demo-upstream/posters/frieren.svg')}" alt="" decoding="async" />
                         <span class="continue-play-overlay" aria-hidden="true">${icon('play')}</span>
                       </div>
                       <div style="flex:1;min-width:0">
                         <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
                           <span style="font-weight:600;font-size:14px;cursor:pointer" data-open-detail="${escapeHtml(h.anime_id)}">${escapeHtml(title)}</span>
                           <span class="tag tag-blue tabular">第 ${h.episode_number} 话</span>
                           ${h.source_name ? `<span class="tag">${escapeHtml(h.source_name)}</span>` : ''}
                           ${h.route_name ? `<span class="tag">${escapeHtml(h.route_name)}</span>` : ''}
                         </div>
                         <div style="font-size:12px;color:var(--text-secondary);margin-top:4px" class="tabular">
                           已看至 ${formatTime(h.position_sec)}${h.duration_sec > 0 ? ` / ${formatTime(h.duration_sec)} (${pct}%)` : ''} · ${formatRelativeTime(h.updated_at)}
                         </div>
                         <div class="progress-track" style="max-width:340px"><div class="progress-fill" style="width:${pct}%"></div></div>
                       </div>
                       <div style="display:flex;align-items:center;gap:6px">
                         <button class="btn btn-primary btn-sm" data-resume-id="${escapeHtml(h.anime_id)}" data-resume-ep="${h.episode_number}" data-resume-src="${escapeHtml(h.source_id || '')}" data-resume-route="${escapeHtml(h.route_name || '')}">
                           ${icon('play')} 续播
                         </button>
                         <button class="icon-btn" title="删除记录" data-del-id="${escapeHtml(h.anime_id)}" data-del-ep="${h.episode_number}">
                           ${icon('trash')}
                         </button>
                       </div>
                     </div>
                   `;
                 })
                 .join('')}
             </div>`
      }
    `;

    slot.querySelector('#clear-all-history-btn')?.addEventListener('click', async () => {
      await api.clearHistory();
      showToast('已清空所有观看历史');
      renderHistory();
    });

    slot.querySelectorAll('[data-open-detail]').forEach((el) => {
      el.addEventListener('click', () => app.navigate('detail', { id: el.getAttribute('data-open-detail') }));
    });

    slot.querySelectorAll('[data-resume-id]').forEach((btn) => {
      btn.addEventListener('click', () => {
        app.navigate('player', {
          id: btn.getAttribute('data-resume-id'),
          ep: Number(btn.getAttribute('data-resume-ep') || 1),
          sourceId: btn.getAttribute('data-resume-src') || '',
          routeName: btn.getAttribute('data-resume-route') || '',
        });
      });
    });

    slot.querySelectorAll('[data-del-id]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        await api.deleteHistory(btn.getAttribute('data-del-id'), Number(btn.getAttribute('data-del-ep')));
        showToast('已移除该条观看记录');
        renderHistory();
      });
    });
    applyStagger(slot, '.history-item', { stepMs: 24, maxItems: 12, className: 'stagger-row' });
    enhanceImageFade(slot, '.continue-thumb');
  }

  async function renderTab() {
    if (activeTab === 'history') await renderHistory();
    else await renderFavorites();
  }

  const tabIndicator = initSlidingIndicator(container.querySelector('#library-main-tabs'));

  container.querySelectorAll('#library-main-tabs .segmented-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      activeTab = btn.getAttribute('data-tab');
      container.querySelectorAll('#library-main-tabs .segmented-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      tabIndicator.sync(true);
      renderTab();
    });
  });

  container.querySelector('#library-bgm-sync-btn')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    const labelEl = btn.querySelector('span');
    btn.disabled = true;
    if (labelEl) labelEl.textContent = '同步中…';
    try {
      const res = await api.syncBangumi('both');
      const parts = [];
      if (res.pulled > 0) parts.push(`新增 ${res.pulled} 部`);
      if (res.updatedLocal > 0) parts.push(`更新 ${res.updatedLocal} 部`);
      if (res.pushed > 0) parts.push(`推送 ${res.pushed} 部`);
      if (res.pushedEpisodes > 0) parts.push(`点格子 ${res.pushedEpisodes} 集`);
      const detail = parts.length > 0 ? parts.join('、') : '已是最新状态';
      showToast(`Bangumi 同步完成（@${res.user?.nickname || res.user?.username || 'Bangumi'}）：${detail}`, {
        duration: 4600,
      });
      await renderTab();
    } catch (err) {
      const needsToken = /Token/i.test(err.message || '');
      showToast(err.message || 'Bangumi 同步失败', {
        duration: 5000,
        ...(needsToken
          ? {
              actionLabel: '前往设置',
              onAction: () => app.navigate('settings', { section: 'sync' }),
            }
          : {}),
      });
    } finally {
      btn.disabled = false;
      if (labelEl) labelEl.textContent = '同步 Bangumi';
    }
  });

  await renderTab();
}
