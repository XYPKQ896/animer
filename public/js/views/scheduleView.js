import { api, escapeHtml, formatTime } from '../api.js';
import { icon } from '../components/icons.js';
import { applyStagger, enhanceImageFade, initSlidingIndicator, replayAnimation } from '../components/motion.js';
import { showToast } from '../components/toast.js';

const WEEKDAY_LABELS = [
  { id: 1, short: '周一', full: '星期一' },
  { id: 2, short: '周二', full: '星期二' },
  { id: 3, short: '周三', full: '星期三' },
  { id: 4, short: '周四', full: '星期四' },
  { id: 5, short: '周五', full: '星期五' },
  { id: 6, short: '周六', full: '星期六' },
  { id: 7, short: '周日', full: '星期日' },
];

export const STATUS_SHORT_LABELS = {
  watching: '在看',
  plan: '想看',
  completed: '看过',
  dropped: '搁置',
};

export function formatCompactCount(num) {
  const n = Number(num || 0);
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n >= 10000) return `${(n / 10000).toFixed(1)}万`;
  return String(Math.round(n));
}

function getTodayWeekdayId() {
  const day = new Date().getDay();
  return day === 0 ? 7 : day;
}

function loadSavedScheduleSort() {
  try {
    const val = localStorage.getItem('animer:scheduleSort');
    if (val === 'heat' || val === 'score' || val === 'default') return val;
  } catch {
    // ignore storage errors
  }
  return 'heat';
}

function saveScheduleSort(val) {
  try {
    localStorage.setItem('animer:scheduleSort', val);
  } catch {
    // ignore storage errors
  }
}

export function renderAnimeCard(item, ctx = {}) {
  const {
    fav = null,
    progress = null,
    updateInfo = null,
    rankIndex = null,
    isAiringToday = false,
    showQuickResume = false,
    customSub = '',
  } = ctx || {};

  const id = String(item.id ?? item.anime_id ?? '');
  const title = item.titleCn || item.title_cn || item.title || '未命名番剧';
  const orig =
    customSub ||
    (item.title && item.title !== title ? item.title : item.airDate || item.air_date || '');
  const cover = item.cover || '/demo-upstream/posters/frieren.svg';
  const scoreVal = Number(item.score || 0);
  const scoreHtml =
    scoreVal > 0
      ? `<span class="poster-score">${icon('star')}${scoreVal.toFixed(1)}</span>`
      : '';

  let topLeftHtml = '';
  if (rankIndex !== null && rankIndex !== undefined) {
    const topCls = rankIndex <= 3 ? ` rank-top-${rankIndex}` : '';
    topLeftHtml = `<span class="poster-rank-pill${topCls} tabular">#${rankIndex}</span>`;
  } else if (updateInfo && Number(updateInfo.unseen_count || 0) > 0 && Number(updateInfo.latest_episode || 0) > 0) {
    topLeftHtml = `<span class="poster-update-pill tabular">更新至第 ${updateInfo.latest_episode} 话</span>`;
  } else if (isAiringToday && (fav?.status === 'watching' || fav?.status === 'plan')) {
    topLeftHtml = `<span class="poster-today-pill">今日更新</span>`;
  } else if (fav?.status) {
    topLeftHtml = `<span class="poster-status-pill status-${escapeHtml(fav.status)}">${escapeHtml(
      STATUS_SHORT_LABELS[fav.status] || fav.status
    )}</span>`;
  }

  let bottomBadgeHtml = '';
  let progressBarHtml = '';
  const totalEps = Number(item.totalEpisodes || item.total_eps || 0);
  const doingCount = Number(item.doingCount || 0);

  if (progress) {
    const epNum = progress.episode_number;
    const pct =
      progress.duration_sec > 0
        ? Math.min(100, Math.round((progress.position_sec / progress.duration_sec) * 100))
        : 0;
    bottomBadgeHtml = `<span class="poster-badge has-progress tabular">看到第 ${epNum} 话</span>`;
    if (pct > 0) {
      progressBarHtml = `<span class="poster-progress-bar"><span class="poster-progress-fill" style="width:${pct}%"></span></span>`;
    }
  } else if (totalEps > 0) {
    bottomBadgeHtml = `<span class="poster-badge tabular">${totalEps} 话</span>`;
  } else if (doingCount > 0) {
    bottomBadgeHtml = `<span class="poster-badge tabular">${formatCompactCount(doingCount)} 人在看</span>`;
  }

  const hoverPlayHtml =
    showQuickResume
      ? `<button type="button" class="poster-hover-play is-action" data-quick-resume-id="${escapeHtml(id)}" data-quick-resume-ep="${progress ? progress.episode_number : 1}" data-quick-resume-src="${escapeHtml(progress?.source_id || '')}" data-quick-resume-route="${escapeHtml(progress?.route_name || '')}" title="${progress ? `一键续播第 ${progress.episode_number} 话` : '立即播放第 1 话'}" aria-label="立即播放">${icon('play')}</button>`
      : `<span class="poster-hover-play" aria-hidden="true">${icon('play')}</span>`;

  return `
    <article class="anime-card" data-anime-id="${escapeHtml(id)}" tabindex="0" role="button">
      <div class="anime-poster-wrap">
        <img class="anime-poster" src="${escapeHtml(cover)}" alt="${escapeHtml(title)}" loading="lazy" decoding="async" />
        ${hoverPlayHtml}
        ${topLeftHtml}
        ${scoreHtml}
        ${bottomBadgeHtml}
        ${progressBarHtml}
      </div>
      <div class="anime-card-title" title="${escapeHtml(title)}">${escapeHtml(title)}</div>
      <div class="anime-card-sub" title="${escapeHtml(orig)}">${escapeHtml(orig)}</div>
    </article>
  `;
}

export async function renderScheduleView(container, app) {
  const navToken = app.navSeq;
  const isCurrent = () => (typeof app.isNavCurrent === 'function' ? app.isNavCurrent(navToken) : true);
  const todayId = getTodayWeekdayId();
  let selectedDay = app.state.selectedWeekday || todayId;
  let scheduleSort = app.state.scheduleSort || loadSavedScheduleSort();
  let onlyFavorites = Boolean(app.state.scheduleOnlyFav);
  const warmCalendar = api.peek('calendar');

  const favMap = new Map();
  const progressMap = new Map();

  container.innerHTML = `
    <div class="page-container">
      <div class="page-header" style="margin-bottom:14px">
        <div>
          <h1 class="page-title">今日放送</h1>
          <p class="page-subtitle">实时追踪每日新番放送，点击卡片即可智能匹配播放源与弹幕</p>
        </div>
        <button class="btn btn-sm" id="schedule-refresh-btn" title="刷新放送表">
          ${icon('refresh')} 刷新
        </button>
      </div>

      <!-- Sticky Weekday & Sort Toolbar -->
      <div class="schedule-sticky-bar" id="schedule-sticky-bar">
        <div class="segmented" id="weekday-segmented">
          ${WEEKDAY_LABELS.map(
            (w) => `
            <button class="segmented-btn ${w.id === selectedDay ? 'active' : ''}" data-day="${w.id}">
              ${w.short}${w.id === todayId ? '<span class="today-mark" title="今天"></span>' : ''}
            </button>`
          ).join('')}
        </div>

        <div class="schedule-toolbar-right">
          <div class="segmented segmented-compact" id="schedule-sort-segmented" title="放送列表排序方式">
            <button class="segmented-btn ${scheduleSort === 'heat' ? 'active' : ''}" data-sort="heat">热度</button>
            <button class="segmented-btn ${scheduleSort === 'score' ? 'active' : ''}" data-sort="score">评分</button>
            <button class="segmented-btn ${scheduleSort === 'default' ? 'active' : ''}" data-sort="default">默认</button>
          </div>
          <button type="button" class="pill-tab ${onlyFavorites ? 'active' : ''}" id="schedule-only-fav-btn" title="仅显示追番列表中的当日新番">
            <span>仅看已追</span>
            <span class="tabular" id="schedule-fav-count-pill" style="opacity:0.75"></span>
          </button>
        </div>
      </div>

      <div id="schedule-banner-slot"></div>
      <div id="schedule-spotlight-slot"></div>
      <div id="continue-watching-slot"></div>

      <section class="section-block">
        <div class="section-header">
          <h2 class="section-title" id="schedule-day-heading">${WEEKDAY_LABELS.find((w) => w.id === selectedDay)?.full || '今日'}新番</h2>
          <span style="font-size:12.5px;color:var(--text-tertiary)" id="schedule-count-label"></span>
        </div>
        <div id="schedule-grid-slot">
          ${warmCalendar ? '' : `<div class="skeleton-grid">${Array.from({ length: 8 }).map(() => '<div class="skeleton-card"></div>').join('')}</div>`}
        </div>
      </section>
    </div>
  `;

  let calendarData = warmCalendar || null;
  let prefetchTimer = null;

  function schedulePrefetch(animeId) {
    clearTimeout(prefetchTimer);
    if (!animeId) return;
    prefetchTimer = setTimeout(() => api.prefetchSubject(animeId), 120);
  }

  function sortScheduleItems(items) {
    const arr = [...items];
    if (scheduleSort === 'heat') {
      arr.sort(
        (a, b) =>
          (Number(b.doingCount || 0) || Number(b.ratingTotal || 0)) -
            (Number(a.doingCount || 0) || Number(a.ratingTotal || 0)) ||
          Number(b.score || 0) - Number(a.score || 0)
      );
    } else if (scheduleSort === 'score') {
      arr.sort(
        (a, b) =>
          Number(b.score || 0) - Number(a.score || 0) ||
          (Number(b.doingCount || 0) || Number(b.ratingTotal || 0)) -
            (Number(a.doingCount || 0) || Number(a.ratingTotal || 0))
      );
    }
    return arr;
  }

  async function loadUserSignals() {
    const [favRes, histRes] = await Promise.all([
      api.listFavorites('all').catch(() => ({ items: [] })),
      api.listHistory(100, true).catch(() => ({ items: [] })),
    ]);
    if (!isCurrent()) return;
    favMap.clear();
    for (const f of favRes.items || []) {
      favMap.set(String(f.anime_id), f);
    }
    progressMap.clear();
    for (const h of histRes.items || []) {
      progressMap.set(String(h.anime_id), h);
    }
    renderContinueWatching(histRes.items || []);
  }

  function renderContinueWatching(historyItems = []) {
    const slot = container.querySelector('#continue-watching-slot');
    if (!slot) return;
    const recent = (historyItems || []).slice(0, 4);
    if (recent.length === 0) {
      slot.innerHTML = '';
      return;
    }
    api.rememberSubjectPreviews(recent);
    slot.innerHTML = `
      <section class="section-block">
        <div class="section-header">
          <h2 class="section-title">继续观看</h2>
          <button class="btn btn-ghost btn-sm" id="goto-history-btn">全部历史</button>
        </div>
        <div class="continue-strip">
          ${recent
            .map((h) => {
              const pct = h.duration_sec > 0 ? Math.min(100, Math.round((h.position_sec / h.duration_sec) * 100)) : 0;
              const displayTitle = h.anime_title_cn || h.anime_title || `番剧 #${h.anime_id}`;
              return `
                <div class="continue-card" data-resume-anime="${escapeHtml(h.anime_id)}" data-resume-ep="${h.episode_number}" data-resume-source="${escapeHtml(h.source_id || '')}" data-resume-route="${escapeHtml(h.route_name || '')}">
                  <div class="continue-thumb-wrap">
                    <img class="continue-thumb" src="${escapeHtml(h.cover || '/demo-upstream/posters/frieren.svg')}" alt="" decoding="async" />
                    <span class="continue-play-overlay" aria-hidden="true">${icon('play')}</span>
                  </div>
                  <div class="continue-meta">
                    <div class="continue-title">${escapeHtml(displayTitle)}</div>
                    <div class="continue-sub tabular">第 ${h.episode_number} 话 · ${formatTime(h.position_sec)}${h.duration_sec > 0 ? ' / ' + formatTime(h.duration_sec) : ''}</div>
                    <div class="progress-track"><div class="progress-fill" style="width:${pct}%"></div></div>
                  </div>
                </div>
              `;
            })
            .join('')}
        </div>
      </section>
    `;

    slot.querySelector('#goto-history-btn')?.addEventListener('click', () => {
      app.navigate('library', { tab: 'history' });
    });

    slot.querySelectorAll('.continue-card').forEach((card) => {
      card.addEventListener('click', () => {
        const id = card.getAttribute('data-resume-anime');
        const ep = Number(card.getAttribute('data-resume-ep') || 1);
        const sourceId = card.getAttribute('data-resume-source') || '';
        const routeName = card.getAttribute('data-resume-route') || '';
        app.navigate('player', { id, ep, sourceId, routeName });
      });
    });
    applyStagger(slot, '.continue-card', { stepMs: 36, maxItems: 4 });
    enhanceImageFade(slot, '.continue-thumb');
  }

  function renderSelectedDay() {
    if (!calendarData) return;
    const spotlightSlot = container.querySelector('#schedule-spotlight-slot');
    const gridSlot = container.querySelector('#schedule-grid-slot');
    const heading = container.querySelector('#schedule-day-heading');
    const countLabel = container.querySelector('#schedule-count-label');
    const favCountPill = container.querySelector('#schedule-fav-count-pill');
    const dayObj = (calendarData.days || []).find((d) => Number(d.weekday?.id) === Number(selectedDay));
    const rawItems = dayObj?.items || [];
    const sortedItems = sortScheduleItems(rawItems);
    const dayFavCount = sortedItems.filter((it) => favMap.has(String(it.id))).length;
    const visibleItems = onlyFavorites ? sortedItems.filter((it) => favMap.has(String(it.id))) : sortedItems;

    if (favCountPill) {
      favCountPill.textContent = dayFavCount > 0 ? `(${dayFavCount})` : '';
    }

    const wd = WEEKDAY_LABELS.find((w) => w.id === selectedDay);
    const sortHint = scheduleSort === 'heat' ? ' · 按热度' : scheduleSort === 'score' ? ' · 按评分' : '';
    if (heading) {
      heading.textContent = `${wd?.full || ''}放送`;
      replayAnimation(heading, 'title-swap');
    }
    if (countLabel) {
      countLabel.textContent = onlyFavorites
        ? `已追 ${visibleItems.length} / ${rawItems.length} 部${sortHint}`
        : `共 ${visibleItems.length} 部${sortHint}`;
    }

    if (rawItems.length === 0) {
      if (spotlightSlot) spotlightSlot.innerHTML = '';
      gridSlot.innerHTML = `
        <div class="empty-state">
          <div class="empty-state-title">当日暂无放送条目</div>
          <div>可以切换其他星期，或前往「搜索发现」浏览热门榜单</div>
        </div>
      `;
      return;
    }

    api.rememberSubjectPreviews(sortedItems);

    // Feature top anime of the selected day in the cinema Spotlight Hero
    if (spotlightSlot) {
      const featured =
        scheduleSort === 'default'
          ? [...rawItems].sort((a, b) => Number(b.score || 0) - Number(a.score || 0))[0]
          : sortedItems[0];
      const fTitle = featured.titleCn || featured.title || '未命名番剧';
      const fOrig = featured.title && featured.title !== fTitle ? featured.title : '';
      const fBackdrop = featured.cover || '/demo-upstream/posters/frieren.svg';
      const fCover = featured.coverLarge || featured.cover || '/demo-upstream/posters/frieren.svg';
      const fFav = favMap.get(String(featured.id)) || null;
      const fProg = progressMap.get(String(featured.id)) || null;
      const eyebrowText = selectedDay === todayId ? `今日精选 · ${wd?.full || ''}放送` : `${wd?.full || ''}精选`;

      spotlightSlot.innerHTML = `
        <section class="schedule-spotlight" aria-label="精选番剧" data-spotlight-id="${escapeHtml(featured.id)}">
          <div class="spotlight-bg" style="background-image:url('${escapeHtml(fBackdrop)}')"></div>
          <div class="spotlight-scrim"></div>
          <div class="spotlight-content">
            <div style="min-width:0">
              <div class="spotlight-eyebrow">${escapeHtml(eyebrowText)}</div>
              <h2 class="spotlight-title">${escapeHtml(fTitle)}</h2>
              ${fOrig ? `<div class="spotlight-orig">${escapeHtml(fOrig)}</div>` : ''}
              <div class="spotlight-meta">
                ${featured.score > 0 ? `<span class="spotlight-score">${icon('star')} ${Number(featured.score).toFixed(1)}</span>` : ''}
                ${featured.doingCount > 0 ? `<span class="tag tabular">${formatCompactCount(featured.doingCount)} 人在看</span>` : ''}
                ${featured.totalEpisodes > 0 ? `<span class="tag tabular">共 ${featured.totalEpisodes} 话</span>` : ''}
                ${featured.airDate ? `<span class="tabular">首播 ${escapeHtml(featured.airDate)}</span>` : ''}
              </div>
              <div class="spotlight-actions">
                <button class="btn btn-primary" id="spotlight-play-btn">${icon('play')} ${
                  fProg ? `继续观看 第 ${fProg.episode_number} 话` : '立即观看'
                }</button>
                <button class="btn btn-glass" id="spotlight-detail-btn">查看详情</button>
                <button class="btn btn-glass ${fFav ? 'is-fav-active' : ''}" id="spotlight-fav-btn">${
                  fFav ? `★ ${STATUS_SHORT_LABELS[fFav.status] || '已追番'}` : '+ 追番'
                }</button>
              </div>
            </div>
            <img class="hero-spotlight-poster" id="spotlight-poster-btn" src="${escapeHtml(fCover)}" alt="${escapeHtml(fTitle)}" fetchpriority="high" decoding="async" />
          </div>
        </section>
      `;

      spotlightSlot.querySelector('#spotlight-play-btn')?.addEventListener('click', () => {
        if (fProg) {
          app.navigate('player', {
            id: featured.id,
            ep: Number(fProg.episode_number || 1),
            sourceId: fProg.source_id || '',
            routeName: fProg.route_name || '',
          });
        } else {
          app.navigate('player', { id: featured.id, ep: 1 });
        }
      });
      const openFeaturedDetail = () => app.navigate('detail', { id: featured.id });
      spotlightSlot.querySelector('#spotlight-detail-btn')?.addEventListener('click', openFeaturedDetail);
      spotlightSlot.querySelector('#spotlight-poster-btn')?.addEventListener('click', openFeaturedDetail);
      spotlightSlot.querySelector('#spotlight-fav-btn')?.addEventListener('click', async () => {
        const fid = String(featured.id);
        try {
          if (favMap.has(fid)) {
            await api.deleteFavorite(fid);
            favMap.delete(fid);
            showToast(`已将「${fTitle}」移出追番列表`);
          } else {
            const res = await api.upsertFavorite({
              anime_id: fid,
              title: featured.title,
              title_cn: featured.titleCn,
              cover: featured.cover,
              score: featured.score,
              total_eps: featured.totalEpisodes,
              air_date: featured.airDate,
              status: 'watching',
            });
            if (res.item) favMap.set(fid, res.item);
            showToast(`已将「${fTitle}」加入「在看」`);
          }
          renderSelectedDay();
        } catch (err) {
          showToast(`操作失败：${err.message}`);
        }
      });
      spotlightSlot.querySelector('.schedule-spotlight')?.addEventListener('pointerenter', () => schedulePrefetch(featured.id));
      enhanceImageFade(spotlightSlot, '.hero-spotlight-poster');
    }

    if (visibleItems.length === 0) {
      gridSlot.innerHTML = `
        <div class="empty-state">
          <div class="empty-state-title">${wd?.full || '当日'}暂无你正在追的番剧</div>
          <div style="margin-bottom:14px">可以切换其他星期，或查看当日全部 ${rawItems.length} 部新番</div>
          <button class="btn btn-sm" id="schedule-reset-fav-filter">查看当日全部放送</button>
        </div>
      `;
      gridSlot.querySelector('#schedule-reset-fav-filter')?.addEventListener('click', () => {
        onlyFavorites = false;
        app.state.scheduleOnlyFav = false;
        container.querySelector('#schedule-only-fav-btn')?.classList.remove('active');
        renderSelectedDay();
      });
      return;
    }

    const isToday = Number(selectedDay) === Number(todayId);
    gridSlot.innerHTML = `<div class="anime-grid">${visibleItems
      .map((item) =>
        renderAnimeCard(item, {
          fav: favMap.get(String(item.id)) || null,
          progress: progressMap.get(String(item.id)) || null,
          isAiringToday: isToday,
        })
      )
      .join('')}</div>`;

    gridSlot.querySelectorAll('.anime-card').forEach((card) => {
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
    applyStagger(gridSlot, '.anime-card', { stepMs: 24, maxItems: 12 });
    enhanceImageFade(gridSlot, '.anime-poster');
  }

  async function loadCalendar(forceRefresh = false) {
    const bannerSlot = container.querySelector('#schedule-banner-slot');
    try {
      calendarData = await api.getCalendar(forceRefresh);
      if (!isCurrent()) return;
      if (calendarData.offline) {
        bannerSlot.innerHTML = `
          <div class="banner">
            <span>当前无法直连 Bangumi API（${escapeHtml(calendarData.error || '离线模式')}），已切换至内置示例目录以便体验完整流程。</span>
            <button class="btn btn-sm" id="retry-bangumi-btn">重试联网</button>
          </div>
        `;
        bannerSlot.querySelector('#retry-bangumi-btn')?.addEventListener('click', () => loadCalendar(true));
      } else {
        bannerSlot.innerHTML = '';
      }
      renderSelectedDay();
    } catch (err) {
      if (!isCurrent()) return;
      bannerSlot.innerHTML = `<div class="banner">放送表加载失败：${escapeHtml(err.message)}</div>`;
    }
  }

  const weekdayIndicator = initSlidingIndicator(container.querySelector('#weekday-segmented'));
  const sortIndicator = initSlidingIndicator(container.querySelector('#schedule-sort-segmented'));

  container.querySelectorAll('#weekday-segmented .segmented-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      selectedDay = Number(btn.getAttribute('data-day'));
      app.state.selectedWeekday = selectedDay;
      container.querySelectorAll('#weekday-segmented .segmented-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      weekdayIndicator.sync(true);
      renderSelectedDay();
    });
  });

  container.querySelectorAll('#schedule-sort-segmented .segmented-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      scheduleSort = btn.getAttribute('data-sort') || 'heat';
      app.state.scheduleSort = scheduleSort;
      saveScheduleSort(scheduleSort);
      container.querySelectorAll('#schedule-sort-segmented .segmented-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      sortIndicator.sync(true);
      renderSelectedDay();
    });
  });

  container.querySelector('#schedule-only-fav-btn')?.addEventListener('click', (e) => {
    onlyFavorites = !onlyFavorites;
    app.state.scheduleOnlyFav = onlyFavorites;
    e.currentTarget.classList.toggle('active', onlyFavorites);
    renderSelectedDay();
  });

  container.querySelector('#schedule-refresh-btn')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.classList.add('is-spinning');
    btn.disabled = true;
    showToast('正在刷新 Bangumi 放送表…');
    try {
      await loadCalendar(true);
    } finally {
      btn.classList.remove('is-spinning');
      btn.disabled = false;
    }
  });

  if (warmCalendar) {
    renderSelectedDay();
    await loadUserSignals();
    if (isCurrent()) renderSelectedDay();
  } else {
    await Promise.all([loadUserSignals(), loadCalendar(false)]);
    if (isCurrent() && calendarData) renderSelectedDay();
  }
}
