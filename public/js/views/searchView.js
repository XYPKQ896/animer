import { api, escapeHtml } from '../api.js';
import { icon } from '../components/icons.js';
import { applyStagger, enhanceImageFade, initSlidingIndicator } from '../components/motion.js';
import { renderAnimeCard } from './scheduleView.js';

export async function renderSearchView(container, app, params = {}) {
  let query = params.q ?? app.state.lastSearchQuery ?? '';
  let sort = params.sort || 'match';

  container.innerHTML = `
    <div class="page-container">
      <div class="page-header">
        <div>
          <h1 class="page-title">搜索发现</h1>
          <p class="page-subtitle">在 Bangumi 番剧库中检索作品，再按需匹配任意外部动漫源</p>
        </div>
      </div>

      <div class="search-hero-bar">
        <form id="search-page-form" style="display:flex;gap:8px;flex:1;min-width:260px;max-width:600px">
          <input type="text" id="search-page-input" class="input" style="flex:1;height:42px;font-size:14px" placeholder="输入中文名、日文原名或关键词（如：芙莉莲、孤独摇滚、药屋少女）…" value="${escapeHtml(query)}" />
          <button type="submit" class="btn btn-primary" style="height:42px;padding:0 20px">${icon('search')} 搜索</button>
        </form>

        <div class="segmented" id="search-sort-control">
          <button class="segmented-btn ${sort === 'match' ? 'active' : ''}" data-sort="match">相关度</button>
          <button class="segmented-btn ${sort === 'heat' ? 'active' : ''}" data-sort="heat">热度</button>
          <button class="segmented-btn ${sort === 'rank' ? 'active' : ''}" data-sort="rank">评分</button>
        </div>
      </div>

      <div id="search-banner-slot"></div>
      <div id="search-results-slot"></div>
    </div>
  `;

  const navToken = app.navSeq;
  const isCurrent = () => (typeof app.isNavCurrent === 'function' ? app.isNavCurrent(navToken) : true);
  let prefetchTimer = null;

  function schedulePrefetch(animeId) {
    clearTimeout(prefetchTimer);
    if (!animeId) return;
    prefetchTimer = setTimeout(() => api.prefetchSubject(animeId), 120);
  }

  const input = container.querySelector('#search-page-input');
  const resultsSlot = container.querySelector('#search-results-slot');
  const bannerSlot = container.querySelector('#search-banner-slot');

  async function executeSearch(keyword) {
    const q = String(keyword || '').trim();
    app.state.lastSearchQuery = q;

    if (!q) {
      bannerSlot.innerHTML = '';
      resultsSlot.innerHTML = `
        <div class="empty-state">
          <div class="empty-state-title">输入关键词开始搜索</div>
          <div style="margin-bottom:16px">支持中文译名、日文原名或英文简称</div>
          <div class="search-quick-tags">
            ${['葬送的芙莉莲', '药屋少女的呢喃', '孤独摇滚', '胆大党', '迷宫饭']
              .map((kw) => `<button class="search-quick-tag" data-quick-kw="${escapeHtml(kw)}">${escapeHtml(kw)}</button>`)
              .join('')}
          </div>
        </div>
      `;
      resultsSlot.querySelectorAll('[data-quick-kw]').forEach((btn) => {
        btn.addEventListener('click', () => {
          input.value = btn.getAttribute('data-quick-kw');
          executeSearch(input.value);
        });
      });
      return;
    }

    const warmKey = `bgmSearch:${sort}:24:${q.toLowerCase()}`;
    if (!api.peek(warmKey)) {
      resultsSlot.innerHTML = `<div class="skeleton-grid">${Array.from({ length: 6 }).map(() => '<div class="skeleton-card"></div>').join('')}</div>`;
    }
    try {
      const res = await api.searchBangumi(q, sort, 24);
      if (!isCurrent()) return;
      bannerSlot.innerHTML = res.offline
        ? `<div class="banner">当前处于离线示例模式，仅检索内置番剧数据。联网后自动搜索完整 Bangumi 库。</div>`
        : '';

      if (!res.items || res.items.length === 0) {
        resultsSlot.innerHTML = `
          <div class="empty-state">
            <div class="empty-state-title">未找到「${escapeHtml(q)}」相关番剧</div>
            <div>尝试更换更短的关键词或使用日文原名搜索</div>
          </div>
        `;
        return;
      }

      api.rememberSubjectPreviews(res.items);
      resultsSlot.innerHTML = `
        <div class="section-header">
          <span style="font-size:13px;color:var(--text-secondary)">找到 ${res.total || res.items.length} 条结果（展示前 ${res.items.length} 部）</span>
        </div>
        <div class="anime-grid">${res.items.map(renderAnimeCard).join('')}</div>
      `;

      resultsSlot.querySelectorAll('.anime-card').forEach((card) => {
        const id = card.getAttribute('data-anime-id');
        card.addEventListener('click', () => app.navigate('detail', { id }));
        card.addEventListener('pointerenter', () => schedulePrefetch(id));
        card.addEventListener('focusin', () => schedulePrefetch(id));
      });
      applyStagger(resultsSlot, '.anime-card', { stepMs: 26, maxItems: 12 });
      enhanceImageFade(resultsSlot, '.anime-poster');
    } catch (err) {
      if (!isCurrent()) return;
      resultsSlot.innerHTML = `<div class="empty-state"><div class="empty-state-title">搜索失败</div><div>${escapeHtml(err.message)}</div></div>`;
    }
  }

  container.querySelector('#search-page-form').addEventListener('submit', (e) => {
    e.preventDefault();
    executeSearch(input.value);
  });

  const sortIndicator = initSlidingIndicator(container.querySelector('#search-sort-control'));

  container.querySelectorAll('#search-sort-control .segmented-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      sort = btn.getAttribute('data-sort');
      container.querySelectorAll('#search-sort-control .segmented-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      sortIndicator.sync(true);
      if (input.value.trim()) executeSearch(input.value);
    });
  });

  await executeSearch(query);
  if (!query) input.focus();
}
