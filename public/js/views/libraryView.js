import { api, escapeHtml, formatRelativeTime, formatTime } from '../api.js';
import { icon } from '../components/icons.js';
import { applyStagger, enhanceImageFade, initSlidingIndicator } from '../components/motion.js';
import { showToast } from '../components/toast.js';

const STATUS_LABELS = {
  watching: '在看',
  plan: '想看',
  completed: '看过',
  dropped: '搁置',
};

export async function renderLibraryView(container, app, params = {}) {
  let activeTab = params.tab || 'favorites';
  let statusFilter = params.status || 'all';

  container.innerHTML = `
    <div class="page-container">
      <div class="page-header">
        <div>
          <h1 class="page-title">我的追番</h1>
          <p class="page-subtitle">所有收藏清单与精确到秒的观看进度均安全存储在本地 SQLite 数据库</p>
        </div>
        <div class="segmented" id="library-main-tabs">
          <button class="segmented-btn ${activeTab === 'favorites' ? 'active' : ''}" data-tab="favorites">追番收藏</button>
          <button class="segmented-btn ${activeTab === 'history' ? 'active' : ''}" data-tab="history">观看历史</button>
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
    const { items } = await api.listFavorites(statusFilter);
    if (!isCurrent()) return;
    api.rememberSubjectPreviews(items);
    slot.innerHTML = `
      <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px;margin-bottom:18px">
        <div class="source-tabs" style="margin:0" id="fav-status-pills">
          ${[
            ['all', '全部'],
            ['watching', '在看'],
            ['plan', '想看'],
            ['completed', '看过'],
            ['dropped', '搁置'],
          ]
            .map(
              ([k, label]) =>
                `<button class="pill-tab ${statusFilter === k ? 'active' : ''}" data-status="${k}">${label}</button>`
            )
            .join('')}
        </div>
        <span style="font-size:12.5px;color:var(--text-tertiary)">共 ${items.length} 部</span>
      </div>

      ${
        items.length === 0
          ? `<div class="empty-state">
               <div class="empty-state-title">追番列表为空</div>
               <div>前往「今日放送」或「搜索发现」，在番剧详情页点击「追番收藏」即可加入</div>
             </div>`
          : `<div class="anime-grid">
               ${items
                 .map((f) => {
                   const title = f.title_cn || f.title;
                   return `
                     <article class="anime-card" data-anime-id="${escapeHtml(f.anime_id)}">
                       <div class="anime-poster-wrap">
                         <img class="anime-poster" src="${escapeHtml(f.cover || '/demo-upstream/posters/frieren.svg')}" alt="${escapeHtml(title)}" loading="lazy" decoding="async" />
                         <span class="poster-hover-play" aria-hidden="true">${icon('play')}</span>
                         ${f.score > 0 ? `<span class="poster-score">${icon('star')}${Number(f.score).toFixed(1)}</span>` : ''}
                         <span class="poster-badge">${STATUS_LABELS[f.status] || f.status}</span>
                       </div>
                       <div class="anime-card-title">${escapeHtml(title)}</div>
                       <div class="anime-card-sub">${f.total_eps ? `${f.total_eps} 话 · ` : ''}${formatRelativeTime(f.updated_at)}</div>
                     </article>
                   `;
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

    slot.querySelectorAll('.anime-card').forEach((card) => {
      const id = card.getAttribute('data-anime-id');
      card.addEventListener('click', () => app.navigate('detail', { id }));
      card.addEventListener('pointerenter', () => schedulePrefetch(id));
      card.addEventListener('focusin', () => schedulePrefetch(id));
    });
    applyStagger(slot, '.anime-card', { stepMs: 26, maxItems: 12 });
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

  await renderTab();
}
