import { api, escapeHtml } from '../api.js';
import { icon } from '../components/icons.js';
import { applyStagger, enhanceImageFade, initSlidingIndicator } from '../components/motion.js';
import { renderAnimeCard } from './scheduleView.js';

const DISCOVER_PRESETS = [
  { id: 'season', label: '当季热播', defaultSort: 'heat' },
  { id: 'top', label: '历代高分榜', defaultSort: 'rank' },
  { id: 'hot', label: '全站人气榜', defaultSort: 'heat' },
  { id: 'movie', label: '剧场版精选', defaultSort: 'rank' },
];

const YEAR_OPTIONS = [
  { value: '', label: '全部年份' },
  { value: '2026', label: '2026 年' },
  { value: '2025', label: '2025 年' },
  { value: '2024', label: '2024 年' },
  { value: '2023', label: '2023 年' },
  { value: '2022', label: '2022 年' },
  { value: '2021', label: '2021 年' },
  { value: '2020', label: '2020 年' },
  { value: '2010s', label: '2010 年代' },
  { value: 'classic', label: '2010 以前经典' },
];

const SEASON_OPTIONS = [
  { value: '', label: '全年' },
  { value: 'winter', label: '1 月冬番' },
  { value: 'spring', label: '4 月春番' },
  { value: 'summer', label: '7 月夏番' },
  { value: 'fall', label: '10 月秋番' },
];

const TAG_OPTIONS = [
  { value: '', label: '全部题材' },
  { value: '奇幻', label: '奇幻' },
  { value: '悬疑', label: '悬疑' },
  { value: '日常', label: '日常' },
  { value: '恋爱', label: '恋爱' },
  { value: '科幻', label: '科幻' },
  { value: '战斗', label: '战斗' },
  { value: '搞笑', label: '搞笑' },
  { value: '校园', label: '校园' },
  { value: '治愈', label: '治愈' },
  { value: '音乐', label: '音乐' },
  { value: '原创', label: '原创' },
  { value: '国产', label: '国漫' },
];

export async function renderSearchView(container, app, params = {}) {
  let query = params.q ?? app.state.lastSearchQuery ?? '';
  let searchSort = params.sort || 'match';

  if (!app.state.discoverState) {
    app.state.discoverState = {
      preset: 'season',
      sort: 'heat',
      year: '',
      season: '',
      tag: '',
    };
  }
  const disc = app.state.discoverState;

  container.innerHTML = `
    <div class="page-container">
      <div class="page-header" style="margin-bottom:16px">
        <div>
          <h1 class="page-title">搜索发现</h1>
          <p class="page-subtitle">探索当季热门新番与历代高分榜，或按关键词与题材标签精准检索 Bangumi 番剧库</p>
        </div>
      </div>

      <div class="search-hero-bar">
        <form id="search-page-form" style="display:flex;gap:8px;flex:1;min-width:260px;max-width:600px;position:relative">
          <div style="position:relative;flex:1;display:flex">
            <input type="text" id="search-page-input" class="input" style="flex:1;height:40px;font-size:14px;padding-right:32px" placeholder="搜索中文名、日文原名或关键词（清空即回到发现广场）…" value="${escapeHtml(query)}" />
            <button type="button" id="search-clear-btn" class="search-input-clear ${query ? '' : 'hidden'}" title="清空并返回发现广场" aria-label="清空">${icon('close')}</button>
          </div>
          <button type="submit" class="btn btn-primary" style="height:40px;padding:0 18px">${icon('search')} 搜索</button>
        </form>

        <div class="segmented ${query ? '' : 'hidden'}" id="search-sort-control">
          <button class="segmented-btn ${searchSort === 'match' ? 'active' : ''}" data-sort="match">相关度</button>
          <button class="segmented-btn ${searchSort === 'heat' ? 'active' : ''}" data-sort="heat">热度</button>
          <button class="segmented-btn ${searchSort === 'rank' ? 'active' : ''}" data-sort="rank">评分</button>
        </div>

        <div class="segmented ${query ? 'hidden' : ''}" id="discover-sort-control">
          <button class="segmented-btn ${disc.sort === 'heat' ? 'active' : ''}" data-dsort="heat">热度</button>
          <button class="segmented-btn ${disc.sort === 'rank' ? 'active' : ''}" data-dsort="rank">排名</button>
          <button class="segmented-btn ${disc.sort === 'score' ? 'active' : ''}" data-dsort="score">评分</button>
        </div>
      </div>

      <!-- Discover Plaza Presets & Filters (visible when keyword is empty) -->
      <div class="discover-controls ${query ? 'hidden' : ''}" id="discover-controls-slot">
        <div class="discover-toolbar-top">
          <div class="segmented" id="discover-presets">
            ${DISCOVER_PRESETS.map(
              (p) => `<button class="segmented-btn ${disc.preset === p.id ? 'active' : ''}" data-preset="${p.id}">${escapeHtml(p.label)}</button>`
            ).join('')}
          </div>

          <div class="discover-select-group">
            <select id="discover-year-select" class="select" style="height:32px;font-size:12.5px" aria-label="按年份筛选">
              ${YEAR_OPTIONS.map(
                (y) => `<option value="${y.value}" ${disc.year === y.value ? 'selected' : ''}>${escapeHtml(y.label)}</option>`
              ).join('')}
            </select>
            <select id="discover-season-select" class="select" style="height:32px;font-size:12.5px" aria-label="按季度筛选" ${/^\d{4}$/.test(disc.year) ? '' : 'disabled'}>
              ${SEASON_OPTIONS.map(
                (s) => `<option value="${s.value}" ${disc.season === s.value ? 'selected' : ''}>${escapeHtml(s.label)}</option>`
              ).join('')}
            </select>
          </div>
        </div>

        <div class="discover-tag-pills" id="discover-tag-pills">
          ${TAG_OPTIONS.map(
            (t) => `<button type="button" class="pill-tab ${disc.tag === t.value ? 'active' : ''}" data-dtag="${escapeHtml(t.value)}">${escapeHtml(t.label)}</button>`
          ).join('')}
        </div>
      </div>

      <div id="search-banner-slot"></div>
      <div id="search-results-slot"></div>
    </div>
  `;

  const navToken = app.navSeq;
  const isCurrent = () => (typeof app.isNavCurrent === 'function' ? app.isNavCurrent(navToken) : true);
  let prefetchTimer = null;
  let discoverReqSeq = 0;
  let discoverLoadedItems = [];
  let discoverTotal = 0;
  let discoverSeasonLabel = '';

  const favMap = new Map();
  const progressMap = new Map();

  function schedulePrefetch(animeId) {
    clearTimeout(prefetchTimer);
    if (!animeId) return;
    prefetchTimer = setTimeout(() => api.prefetchSubject(animeId), 120);
  }

  const input = container.querySelector('#search-page-input');
  const clearBtn = container.querySelector('#search-clear-btn');
  const resultsSlot = container.querySelector('#search-results-slot');
  const bannerSlot = container.querySelector('#search-banner-slot');
  const searchSortEl = container.querySelector('#search-sort-control');
  const discoverSortEl = container.querySelector('#discover-sort-control');
  const discoverControlsEl = container.querySelector('#discover-controls-slot');
  const yearSelect = container.querySelector('#discover-year-select');
  const seasonSelect = container.querySelector('#discover-season-select');

  const searchSortIndicator = initSlidingIndicator(searchSortEl);
  const discoverSortIndicator = initSlidingIndicator(discoverSortEl);
  const presetIndicator = initSlidingIndicator(container.querySelector('#discover-presets'));

  function syncModeVisibility(hasQuery) {
    clearBtn.classList.toggle('hidden', !hasQuery);
    searchSortEl.classList.toggle('hidden', !hasQuery);
    discoverSortEl.classList.toggle('hidden', hasQuery);
    discoverControlsEl.classList.toggle('hidden', hasQuery);
    requestAnimationFrame(() => {
      if (hasQuery) searchSortIndicator.sync(false);
      else {
        discoverSortIndicator.sync(false);
        presetIndicator.sync(false);
      }
    });
  }

  function wireCards(rootEl) {
    rootEl.querySelectorAll('.anime-card').forEach((card) => {
      if (card.dataset.wired) return;
      card.dataset.wired = '1';
      const id = card.getAttribute('data-anime-id');
      const open = () => app.navigate('detail', { id });
      card.addEventListener('click', open);
      card.addEventListener('pointerenter', () => schedulePrefetch(id));
      card.addEventListener('focusin', () => schedulePrefetch(id));
      card.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          open();
        }
      });
    });
  }

  async function loadUserSignals() {
    const [favRes, histRes] = await Promise.all([
      api.listFavorites('all').catch(() => ({ items: [] })),
      api.listHistory(100, true).catch(() => ({ items: [] })),
    ]);
    if (!isCurrent()) return;
    favMap.clear();
    for (const f of favRes.items || []) favMap.set(String(f.anime_id), f);
    progressMap.clear();
    for (const h of histRes.items || []) progressMap.set(String(h.anime_id), h);
  }

  function renderDiscoverCards({ append = false } = {}) {
    const showRank = disc.preset === 'top' || disc.sort === 'rank';
    const sortTitleMap = { heat: '热度优先', rank: '排名优先', score: '评分优先' };
    const tagLabel = TAG_OPTIONS.find((t) => t.value === disc.tag)?.label || disc.tag;
    const headingParts = [discoverSeasonLabel || '番剧发现'];
    if (disc.tag) headingParts.push(tagLabel);
    headingParts.push(sortTitleMap[disc.sort] || '热度优先');

    if (discoverLoadedItems.length === 0) {
      resultsSlot.innerHTML = `
        <div class="empty-state">
          <div class="empty-state-title">当前筛选条件下暂无番剧</div>
          <div style="margin-bottom:14px">可以放宽年份或题材标签筛选条件重试</div>
          <button class="btn btn-sm" id="discover-reset-filters-btn">重置筛选</button>
        </div>
      `;
      resultsSlot.querySelector('#discover-reset-filters-btn')?.addEventListener('click', () => {
        disc.year = '';
        disc.season = '';
        disc.tag = '';
        yearSelect.value = '';
        seasonSelect.value = '';
        seasonSelect.disabled = true;
        container.querySelectorAll('#discover-tag-pills .pill-tab').forEach((b) => {
          b.classList.toggle('active', b.getAttribute('data-dtag') === '');
        });
        loadDiscover({ reset: true });
      });
      return;
    }

    const hasMore = discoverLoadedItems.length < discoverTotal;

    if (!append) {
      resultsSlot.innerHTML = `
        <div class="section-header">
          <h2 class="section-title">${escapeHtml(headingParts.join(' · '))}</h2>
          <span style="font-size:12.5px;color:var(--text-tertiary)" class="tabular">已展示 ${discoverLoadedItems.length} / ${discoverTotal} 部</span>
        </div>
        <div class="anime-grid" id="discover-anime-grid">
          ${discoverLoadedItems
            .map((item, idx) =>
              renderAnimeCard(item, {
                fav: favMap.get(String(item.id)) || null,
                progress: progressMap.get(String(item.id)) || null,
                rankIndex: showRank ? idx + 1 : null,
              })
            )
            .join('')}
        </div>
        <div class="discover-load-more-wrap" id="discover-load-more-wrap"></div>
      `;
      wireCards(resultsSlot);
      applyStagger(resultsSlot, '.anime-card', { stepMs: 22, maxItems: 12 });
      enhanceImageFade(resultsSlot, '.anime-poster');
    } else {
      const grid = resultsSlot.querySelector('#discover-anime-grid');
      const countEl = resultsSlot.querySelector('.section-header span');
      if (countEl) countEl.textContent = `已展示 ${discoverLoadedItems.length} / ${discoverTotal} 部`;
      if (grid) {
        const prevCount = grid.children.length;
        const newSlice = discoverLoadedItems.slice(prevCount);
        const fragHtml = newSlice
          .map((item, i) =>
            renderAnimeCard(item, {
              fav: favMap.get(String(item.id)) || null,
              progress: progressMap.get(String(item.id)) || null,
              rankIndex: showRank ? prevCount + i + 1 : null,
            })
          )
          .join('');
        grid.insertAdjacentHTML('beforeend', fragHtml);
        wireCards(grid);
        enhanceImageFade(grid, '.anime-poster');
      }
    }

    const moreWrap = resultsSlot.querySelector('#discover-load-more-wrap');
    if (moreWrap) {
      if (hasMore) {
        moreWrap.innerHTML = `<button type="button" class="btn" id="discover-load-more-btn">加载更多（已显示 ${discoverLoadedItems.length} / ${discoverTotal}）</button>`;
        moreWrap.querySelector('#discover-load-more-btn')?.addEventListener('click', () => {
          loadDiscover({ reset: false });
        });
      } else {
        moreWrap.innerHTML = `<span style="font-size:12px;color:var(--text-tertiary)">已显示全部匹配条目</span>`;
      }
    }
  }

  async function loadDiscover({ reset = true } = {}) {
    const reqId = ++discoverReqSeq;
    const offset = reset ? 0 : discoverLoadedItems.length;

    const warmKey = `bgmDiscover:${disc.preset}:${disc.sort}:${disc.year}:${disc.season}:${disc.tag}:24:${offset}`;
    if (reset && !api.peek(warmKey)) {
      resultsSlot.innerHTML = `<div class="skeleton-grid">${Array.from({ length: 10 }).map(() => '<div class="skeleton-card"></div>').join('')}</div>`;
    } else if (!reset) {
      const btn = resultsSlot.querySelector('#discover-load-more-btn');
      if (btn) {
        btn.disabled = true;
        btn.textContent = '正在加载更多…';
      }
    }

    try {
      const res = await api.discoverBangumi({
        preset: disc.preset,
        sort: disc.sort,
        year: disc.year,
        season: disc.season,
        tag: disc.tag,
        limit: 24,
        offset,
      });
      if (!isCurrent() || reqId !== discoverReqSeq) return;

      bannerSlot.innerHTML = res.offline
        ? `<div class="banner">当前无法直连 Bangumi API，已展示内置示例番剧。联网后将自动加载完整榜单。</div>`
        : '';

      const newItems = res.items || [];
      api.rememberSubjectPreviews(newItems);
      discoverSeasonLabel = res.seasonLabel || '';
      discoverTotal = Number(res.total || newItems.length);

      if (reset) {
        discoverLoadedItems = newItems;
        renderDiscoverCards({ append: false });
      } else {
        const seenIds = new Set(discoverLoadedItems.map((x) => String(x.id)));
        for (const it of newItems) {
          if (!seenIds.has(String(it.id))) {
            seenIds.add(String(it.id));
            discoverLoadedItems.push(it);
          }
        }
        renderDiscoverCards({ append: true });
      }
    } catch (err) {
      if (!isCurrent() || reqId !== discoverReqSeq) return;
      if (reset) {
        resultsSlot.innerHTML = `<div class="empty-state"><div class="empty-state-title">榜单加载失败</div><div>${escapeHtml(err.message)}</div></div>`;
      }
    }
  }

  async function executeSearch(keyword) {
    const q = String(keyword || '').trim();
    app.state.lastSearchQuery = q;
    syncModeVisibility(Boolean(q));

    if (!q) {
      await loadDiscover({ reset: true });
      return;
    }

    const warmKey = `bgmSearch:${searchSort}:24:${q.toLowerCase()}`;
    if (!api.peek(warmKey)) {
      resultsSlot.innerHTML = `<div class="skeleton-grid">${Array.from({ length: 8 }).map(() => '<div class="skeleton-card"></div>').join('')}</div>`;
    }
    try {
      const res = await api.searchBangumi(q, searchSort, 24);
      if (!isCurrent()) return;
      bannerSlot.innerHTML = res.offline
        ? `<div class="banner">当前处于离线示例模式，仅检索内置番剧数据。联网后自动搜索完整 Bangumi 库。</div>`
        : '';

      if (!res.items || res.items.length === 0) {
        resultsSlot.innerHTML = `
          <div class="empty-state">
            <div class="empty-state-title">未找到「${escapeHtml(q)}」相关番剧</div>
            <div style="margin-bottom:14px">尝试更换更短的关键词或使用日文原名搜索</div>
            <button type="button" class="btn btn-sm" id="search-back-discover-btn">返回发现广场</button>
          </div>
        `;
        resultsSlot.querySelector('#search-back-discover-btn')?.addEventListener('click', () => {
          input.value = '';
          executeSearch('');
        });
        return;
      }

      api.rememberSubjectPreviews(res.items);
      resultsSlot.innerHTML = `
        <div class="section-header">
          <span style="font-size:13px;color:var(--text-secondary)">找到 ${res.total || res.items.length} 条结果（展示前 ${res.items.length} 部）</span>
          <button type="button" class="btn btn-ghost btn-sm" id="search-back-discover-btn">清空并返回发现广场</button>
        </div>
        <div class="anime-grid">${res.items
          .map((item) =>
            renderAnimeCard(item, {
              fav: favMap.get(String(item.id)) || null,
              progress: progressMap.get(String(item.id)) || null,
            })
          )
          .join('')}</div>
      `;

      resultsSlot.querySelector('#search-back-discover-btn')?.addEventListener('click', () => {
        input.value = '';
        executeSearch('');
      });

      wireCards(resultsSlot);
      applyStagger(resultsSlot, '.anime-card', { stepMs: 24, maxItems: 12 });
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

  clearBtn.addEventListener('click', () => {
    input.value = '';
    executeSearch('');
  });

  input.addEventListener('input', () => {
    clearBtn.classList.toggle('hidden', !input.value.trim());
  });

  // Search-mode sort segmented
  container.querySelectorAll('#search-sort-control .segmented-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      searchSort = btn.getAttribute('data-sort');
      container.querySelectorAll('#search-sort-control .segmented-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      searchSortIndicator.sync(true);
      if (input.value.trim()) executeSearch(input.value);
    });
  });

  // Discover-mode sort segmented
  container.querySelectorAll('#discover-sort-control .segmented-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      disc.sort = btn.getAttribute('data-dsort') || 'heat';
      container.querySelectorAll('#discover-sort-control .segmented-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      discoverSortIndicator.sync(true);
      loadDiscover({ reset: true });
    });
  });

  // Discover presets
  container.querySelectorAll('#discover-presets .segmented-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const nextPreset = btn.getAttribute('data-preset') || 'season';
      const presetObj = DISCOVER_PRESETS.find((p) => p.id === nextPreset);
      disc.preset = nextPreset;
      disc.sort = presetObj?.defaultSort || 'heat';
      if (nextPreset === 'season') {
        disc.year = '';
        disc.season = '';
        yearSelect.value = '';
        seasonSelect.value = '';
        seasonSelect.disabled = true;
      }
      container.querySelectorAll('#discover-presets .segmented-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      presetIndicator.sync(true);

      container.querySelectorAll('#discover-sort-control .segmented-btn').forEach((b) => {
        b.classList.toggle('active', b.getAttribute('data-dsort') === disc.sort);
      });
      discoverSortIndicator.sync(true);
      loadDiscover({ reset: true });
    });
  });

  // Year & Season selectors
  yearSelect.addEventListener('change', () => {
    disc.year = yearSelect.value;
    const isExactYear = /^\d{4}$/.test(disc.year);
    seasonSelect.disabled = !isExactYear;
    if (!isExactYear) {
      disc.season = '';
      seasonSelect.value = '';
    }
    loadDiscover({ reset: true });
  });

  seasonSelect.addEventListener('change', () => {
    disc.season = seasonSelect.value;
    loadDiscover({ reset: true });
  });

  // Genre tag pills
  container.querySelectorAll('#discover-tag-pills .pill-tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      disc.tag = btn.getAttribute('data-dtag') || '';
      container.querySelectorAll('#discover-tag-pills .pill-tab').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      loadDiscover({ reset: true });
    });
  });

  await Promise.all([loadUserSignals(), executeSearch(query)]);
  if (isCurrent() && !String(input.value || '').trim() && discoverLoadedItems.length > 0) {
    renderDiscoverCards({ append: false });
  }
}
