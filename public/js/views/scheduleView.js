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

function getTodayWeekdayId() {
  const day = new Date().getDay();
  return day === 0 ? 7 : day;
}

export function renderAnimeCard(item) {
  const title = item.titleCn || item.title || '未命名番剧';
  const orig = item.title && item.title !== title ? item.title : item.airDate || '';
  const cover = item.cover || '/demo-upstream/posters/frieren.svg';
  const scoreHtml =
    item.score > 0
      ? `<span class="poster-score">${icon('star')}${Number(item.score).toFixed(1)}</span>`
      : '';
  const epBadge =
    item.totalEpisodes > 0
      ? `<span class="poster-badge tabular">${item.totalEpisodes} 话</span>`
      : '';

  return `
    <article class="anime-card" data-anime-id="${escapeHtml(item.id)}" tabindex="0" role="button">
      <div class="anime-poster-wrap">
        <img class="anime-poster" src="${escapeHtml(cover)}" alt="${escapeHtml(title)}" loading="lazy" decoding="async" />
        <span class="poster-hover-play" aria-hidden="true">${icon('play')}</span>
        ${scoreHtml}
        ${epBadge}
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
  const warmCalendar = api.peek('calendar');

  container.innerHTML = `
    <div class="page-container">
      <div class="page-header">
        <div>
          <h1 class="page-title">今日放送</h1>
          <p class="page-subtitle">元数据来自 Bangumi 公开番剧库，播放源与元数据完全解耦</p>
        </div>
        <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
          <div class="segmented" id="weekday-segmented">
            ${WEEKDAY_LABELS.map(
              (w) => `
              <button class="segmented-btn ${w.id === selectedDay ? 'active' : ''}" data-day="${w.id}">
                ${w.short}${w.id === todayId ? '<span class="today-mark" title="今天"></span>' : ''}
              </button>`
            ).join('')}
          </div>
          <button class="btn btn-sm" id="schedule-refresh-btn" title="刷新放送表">
            ${icon('refresh')} 刷新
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

  async function loadContinueWatching() {
    const slot = container.querySelector('#continue-watching-slot');
    if (!slot) return;
    try {
      const { items } = await api.listHistory(4, true);
      if (!isCurrent()) return;
      if (!items || items.length === 0) {
        slot.innerHTML = '';
        return;
      }
      api.rememberSubjectPreviews(items);
      slot.innerHTML = `
        <section class="section-block">
          <div class="section-header">
            <h2 class="section-title">继续观看</h2>
            <button class="btn btn-ghost btn-sm" id="goto-history-btn">全部历史</button>
          </div>
          <div class="continue-strip">
            ${items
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
    } catch {
      slot.innerHTML = '';
    }
  }

  function renderSelectedDay() {
    if (!calendarData) return;
    const spotlightSlot = container.querySelector('#schedule-spotlight-slot');
    const gridSlot = container.querySelector('#schedule-grid-slot');
    const heading = container.querySelector('#schedule-day-heading');
    const countLabel = container.querySelector('#schedule-count-label');
    const dayObj = (calendarData.days || []).find((d) => Number(d.weekday?.id) === Number(selectedDay));
    const items = dayObj?.items || [];

    const wd = WEEKDAY_LABELS.find((w) => w.id === selectedDay);
    if (heading) {
      heading.textContent = `${wd?.full || ''}放送`;
      replayAnimation(heading, 'title-swap');
    }
    if (countLabel) countLabel.textContent = `共 ${items.length} 部`;

    if (items.length === 0) {
      if (spotlightSlot) spotlightSlot.innerHTML = '';
      gridSlot.innerHTML = `
        <div class="empty-state">
          <div class="empty-state-title">当日暂无放送条目</div>
          <div>可以切换其他星期，或按 ⌘K 搜索任意番剧</div>
        </div>
      `;
      return;
    }

    // Feature top-rated anime of the selected day in the cinema Spotlight Hero
    api.rememberSubjectPreviews(items);
    if (spotlightSlot) {
      const featured = [...items].sort((a, b) => Number(b.score || 0) - Number(a.score || 0))[0];
      const fTitle = featured.titleCn || featured.title || '未命名番剧';
      const fOrig = featured.title && featured.title !== fTitle ? featured.title : '';
      const fBackdrop = featured.cover || '/demo-upstream/posters/frieren.svg';
      const fCover = featured.coverLarge || featured.cover || '/demo-upstream/posters/frieren.svg';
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
                ${featured.totalEpisodes > 0 ? `<span class="tag tabular">共 ${featured.totalEpisodes} 话</span>` : ''}
                ${featured.airDate ? `<span class="tabular">首播 ${escapeHtml(featured.airDate)}</span>` : ''}
              </div>
              <div class="spotlight-actions">
                <button class="btn btn-primary" id="spotlight-play-btn">${icon('play')} 立即观看</button>
                <button class="btn btn-glass" id="spotlight-detail-btn">查看详情</button>
              </div>
            </div>
            <img class="hero-spotlight-poster" id="spotlight-poster-btn" src="${escapeHtml(fCover)}" alt="${escapeHtml(fTitle)}" fetchpriority="high" decoding="async" />
          </div>
        </section>
      `;
      spotlightSlot.querySelector('#spotlight-play-btn')?.addEventListener('click', () => {
        app.navigate('player', { id: featured.id, ep: 1 });
      });
      const openFeaturedDetail = () => app.navigate('detail', { id: featured.id });
      spotlightSlot.querySelector('#spotlight-detail-btn')?.addEventListener('click', openFeaturedDetail);
      spotlightSlot.querySelector('#spotlight-poster-btn')?.addEventListener('click', openFeaturedDetail);
      spotlightSlot.querySelector('.schedule-spotlight')?.addEventListener('pointerenter', () => schedulePrefetch(featured.id));
      enhanceImageFade(spotlightSlot, '.hero-spotlight-poster');
    }

    gridSlot.innerHTML = `<div class="anime-grid">${items.map(renderAnimeCard).join('')}</div>`;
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
    applyStagger(gridSlot, '.anime-card', { stepMs: 28, maxItems: 12 });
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
    await loadContinueWatching();
  } else {
    await Promise.all([loadContinueWatching(), loadCalendar(false)]);
  }
}
