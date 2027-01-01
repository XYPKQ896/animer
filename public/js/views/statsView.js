import { api, escapeHtml, formatRelativeTime } from '../api.js';
import { icon } from '../components/icons.js';
import { applyStagger, enhanceImageFade, initSlidingIndicator } from '../components/motion.js';
import { showToast } from '../components/toast.js';

const RANGE_OPTIONS = [
  { id: '7d', label: '近 7 天' },
  { id: '30d', label: '近 30 天' },
  { id: 'year', label: '今年' },
  { id: 'all', label: '全部' },
];

const STATUS_META = [
  { key: 'completed', label: '看过', color: '#30d158' },
  { key: 'watching', label: '在看', color: '#0a84ff' },
  { key: 'plan', label: '想看', color: '#f5a623' },
  { key: 'dropped', label: '搁置', color: '#8e96a6' },
];

function formatDurationHuman(totalSec) {
  const s = Math.max(0, Math.round(Number(totalSec || 0)));
  if (s < 60) return `${s} 秒`;
  const mins = Math.round(s / 60);
  if (mins < 60) return `${mins} 分钟`;
  const hours = s / 3600;
  if (hours < 10) return `${hours.toFixed(1)} 小时`;
  return `${Math.round(hours)} 小时`;
}

function buildDonutSvg(statusCounts = {}) {
  const total = STATUS_META.reduce((sum, item) => sum + Number(statusCounts[item.key] || 0), 0);
  const radius = 56;
  const cx = 74;
  const cy = 74;
  const circumference = 2 * Math.PI * radius;

  if (total <= 0) {
    return `
      <svg viewBox="0 0 148 148" width="148" height="148" aria-label="追番状态分布">
        <circle cx="${cx}" cy="${cy}" r="${radius}" fill="none" stroke="rgba(255,255,255,0.08)" stroke-width="14" />
      </svg>
    `;
  }

  let offset = 0;
  const segments = STATUS_META.map((item) => {
    const count = Number(statusCounts[item.key] || 0);
    if (count <= 0) return '';
    const frac = count / total;
    const len = Math.max(2, frac * circumference - 2);
    const seg = `
      <circle
        cx="${cx}" cy="${cy}" r="${radius}"
        fill="none"
        stroke="${item.color}"
        stroke-width="14"
        stroke-linecap="round"
        stroke-dasharray="${len.toFixed(2)} ${circumference.toFixed(2)}"
        stroke-dashoffset="${(-offset).toFixed(2)}"
        transform="rotate(-90 ${cx} ${cy})"
      />
    `;
    offset += frac * circumference;
    return seg;
  }).join('');

  return `
    <svg viewBox="0 0 148 148" width="148" height="148" aria-label="追番状态分布">
      <circle cx="${cx}" cy="${cy}" r="${radius}" fill="none" stroke="rgba(255,255,255,0.06)" stroke-width="14" />
      ${segments}
    </svg>
  `;
}

function buildHeatmapHtml(cells = []) {
  if (!Array.isArray(cells) || cells.length === 0) {
    return '<div class="stats-panel-sub">暂无活跃数据</div>';
  }
  const numWeeks = Math.ceil(cells.length / 7);
  const monthLabels = new Array(numWeeks).fill('');
  let lastMonth = -1;
  let lastLabelWeek = -99;
  for (let w = 0; w < numWeeks; w++) {
    const firstCell = cells[w * 7];
    if (!firstCell) continue;
    if (firstCell.month !== lastMonth) {
      lastMonth = firstCell.month;
      // Skip tiny partial leading week (e.g. Dec 28 right before Jan 4) so adjacent month labels never collide
      const nextWeekMonth = cells[(w + 1) * 7]?.month;
      const next2WeekMonth = cells[(w + 2) * 7]?.month;
      if (w === 0 && (nextWeekMonth !== firstCell.month || next2WeekMonth !== firstCell.month)) {
        continue;
      }
      if (w - lastLabelWeek >= 3) {
        monthLabels[w] = `${firstCell.month}月`;
        lastLabelWeek = w;
      }
    }
  }

  const monthsHtml = monthLabels
    .map((lbl) => `<span class="stats-heatmap-month-lbl">${escapeHtml(lbl)}</span>`)
    .join('');

  const cellsHtml = cells
    .map((c) => {
      const lvCls = c.level > 0 ? ` lv-${c.level}` : '';
      const tip =
        c.watchedSec > 0
          ? `${c.dateKey} · 观看 ${formatDurationHuman(c.watchedSec)} · ${c.episodes} 集`
          : `${c.dateKey} · 无观影记录`;
      return `<span class="stats-heat-cell${lvCls}" data-heat-tip="${escapeHtml(tip)}" title="${escapeHtml(tip)}"></span>`;
    })
    .join('');

  return `
    <div class="stats-heatmap-scroll">
      <div class="stats-heatmap-wrap">
        <div class="stats-heatmap-months">${monthsHtml}</div>
        <div class="stats-heatmap-body">
          <div class="stats-heatmap-weekdays" aria-hidden="true">
            <span></span><span>一</span><span></span><span>三</span><span></span><span>五</span><span></span>
          </div>
          <div class="stats-heatmap-grid" id="stats-heatmap-grid">${cellsHtml}</div>
        </div>
      </div>
    </div>
  `;
}

/**
 * Pure procedural high-DPI PNG share card (1200x720) rendered on offscreen Canvas.
 * Uses zero cross-origin images so canvas export never taints or throws SecurityError.
 */
function exportShareCardPng(data, rangeLabel) {
  const width = 1200;
  const height = 720;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('浏览器不支持 Canvas 绘图');

  const { summary, persona, topTags, heatmap } = data;
  const roundRect = (x, y, w, h, r) => {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  };

  // Obsidian background + ambient cinema radial glows
  ctx.fillStyle = '#0b0d11';
  ctx.fillRect(0, 0, width, height);

  const g1 = ctx.createRadialGradient(160, 80, 10, 160, 80, 520);
  g1.addColorStop(0, 'rgba(10, 132, 255, 0.28)');
  g1.addColorStop(1, 'rgba(10, 132, 255, 0)');
  ctx.fillStyle = g1;
  ctx.fillRect(0, 0, width, height);

  const g2 = ctx.createRadialGradient(1040, 620, 10, 1040, 620, 480);
  g2.addColorStop(0, 'rgba(48, 209, 88, 0.22)');
  g2.addColorStop(1, 'rgba(48, 209, 88, 0)');
  ctx.fillStyle = g2;
  ctx.fillRect(0, 0, width, height);

  // Outer card frame
  roundRect(38, 34, width - 76, height - 68, 26);
  ctx.fillStyle = 'rgba(22, 25, 33, 0.88)';
  ctx.fill();
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.11)';
  ctx.lineWidth = 1.5;
  ctx.stroke();

  const fontSans = '-apple-system, BlinkMacSystemFont, "PingFang SC", "Helvetica Neue", sans-serif';

  // Header brand + range
  ctx.fillStyle = '#5eb2ff';
  ctx.font = `700 15px ${fontSans}`;
  ctx.fillText(`ANIMER WRAPPED · ${rangeLabel.toUpperCase()}`, 78, 86);

  ctx.fillStyle = '#6f7787';
  ctx.font = `500 14px ${fontSans}`;
  const dateStr = new Date().toLocaleDateString('zh-CN');
  ctx.textAlign = 'right';
  ctx.fillText(`生成于 ${dateStr}`, width - 78, 86);
  ctx.textAlign = 'left';

  // Persona headline
  ctx.fillStyle = '#f2f4f8';
  ctx.font = `700 38px ${fontSans}`;
  ctx.fillText(persona?.title || '番剧漫游者', 78, 144);

  ctx.fillStyle = '#a4acb9';
  ctx.font = `400 17px ${fontSans}`;
  ctx.fillText((persona?.subtitle || '').slice(0, 52), 78, 178);

  // 4 KPI boxes
  const kpis = [
    { label: '累计看番时长', val: formatDurationHuman(summary.totalWatchedSec), sub: `日均 ${summary.avgDailyMinutes} 分钟` },
    { label: '观看剧集', val: `${summary.totalEpisodesTouched} 集`, sub: `完整看完 ${summary.completedEpisodes} 集` },
    { label: '补番完成率', val: `${summary.completionRate}%`, sub: `收藏 ${summary.totalFavorites} 部` },
    { label: '平均评分', val: summary.avgScore > 0 ? `★ ${summary.avgScore.toFixed(2)}` : '—', sub: `最长连击 ${summary.longestStreak} 天` },
  ];

  const boxW = 248;
  const boxH = 118;
  kpis.forEach((k, idx) => {
    const bx = 78 + idx * (boxW + 18);
    const by = 212;
    roundRect(bx, by, boxW, boxH, 16);
    ctx.fillStyle = 'rgba(255, 255, 255, 0.045)';
    ctx.fill();
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.08)';
    ctx.lineWidth = 1;
    ctx.stroke();

    ctx.fillStyle = '#a4acb9';
    ctx.font = `600 14px ${fontSans}`;
    ctx.fillText(k.label, bx + 20, by + 32);

    ctx.fillStyle = '#f2f4f8';
    ctx.font = `700 30px ${fontSans}`;
    ctx.fillText(k.val, bx + 20, by + 74);

    ctx.fillStyle = '#6f7787';
    ctx.font = `500 13px ${fontSans}`;
    ctx.fillText(k.sub, bx + 20, by + 100);
  });

  // Mini 28-week heatmap
  ctx.fillStyle = '#a4acb9';
  ctx.font = `600 15px ${fontSans}`;
  ctx.fillText('近期看番活跃热力图', 78, 376);

  const recentCells = (heatmap || []).slice(-28 * 7);
  const cellSize = 14;
  const cellGap = 4;
  const levelColors = [
    'rgba(255,255,255,0.06)',
    'rgba(10,132,255,0.34)',
    'rgba(10,132,255,0.62)',
    'rgba(48,209,88,0.72)',
    '#30d158',
  ];
  recentCells.forEach((cell, i) => {
    const col = Math.floor(i / 7);
    const row = i % 7;
    const x = 78 + col * (cellSize + cellGap);
    const y = 394 + row * (cellSize + cellGap);
    roundRect(x, y, cellSize, cellSize, 3.5);
    ctx.fillStyle = levelColors[cell.level] || levelColors[0];
    ctx.fill();
  });

  // Top Genre Tags on right column
  const rightX = 630;
  ctx.fillStyle = '#a4acb9';
  ctx.font = `600 15px ${fontSans}`;
  ctx.fillText('最爱番剧题材', rightX, 376);

  const tagsToDraw = (topTags || []).slice(0, 5);
  if (tagsToDraw.length === 0) {
    ctx.fillStyle = '#6f7787';
    ctx.font = `400 14px ${fontSans}`;
    ctx.fillText('在「观影报告」中点击补全题材标签即可展示', rightX, 418);
  } else {
    tagsToDraw.forEach((t, idx) => {
      const ty = 408 + idx * 34;
      ctx.fillStyle = '#f2f4f8';
      ctx.font = `500 14px ${fontSans}`;
      ctx.fillText(t.tag, rightX, ty);

      const barX = rightX + 94;
      const barW = 340;
      roundRect(barX, ty - 11, barW, 10, 5);
      ctx.fillStyle = 'rgba(255,255,255,0.07)';
      ctx.fill();

      const fillW = Math.max(12, Math.round((t.pct / 100) * barW));
      roundRect(barX, ty - 11, fillW, 10, 5);
      const grad = ctx.createLinearGradient(barX, 0, barX + fillW, 0);
      grad.addColorStop(0, '#0a84ff');
      grad.addColorStop(1, '#30d158');
      ctx.fillStyle = grad;
      ctx.fill();

      ctx.fillStyle = '#a4acb9';
      ctx.font = `600 13px ${fontSans}`;
      ctx.textAlign = 'right';
      ctx.fillText(`${t.count}`, width - 78, ty);
      ctx.textAlign = 'left';
    });
  }

  // Footer
  ctx.strokeStyle = 'rgba(255,255,255,0.08)';
  ctx.beginPath();
  ctx.moveTo(78, height - 96);
  ctx.lineTo(width - 78, height - 96);
  ctx.stroke();

  ctx.fillStyle = '#a4acb9';
  ctx.font = `600 15px ${fontSans}`;
  ctx.fillText('Animer · macOS 本地看番', 78, height - 62);
  ctx.fillStyle = '#6f7787';
  ctx.font = `400 13px ${fontSans}`;
  ctx.textAlign = 'right';
  ctx.fillText(
    `活跃 ${summary.activeDays} 天 · 当前连击 ${summary.currentStreak} 天 · 涉及 ${summary.uniqueAnimeWatched} 部番剧`,
    width - 78,
    height - 62
  );

  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (!blob) {
        reject(new Error('导出图片失败'));
        return;
      }
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `animer-wrapped-${new Date().toISOString().slice(0, 10)}.png`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      resolve();
    }, 'image/png');
  });
}

export async function renderStatsView(container, app, params = {}) {
  let activeRange = ['7d', '30d', 'year', 'all'].includes(params.range)
    ? params.range
    : app.state.statsRange || 'year';
  let latestData = null;

  const navToken = app.navSeq;
  const isCurrent = () => (typeof app.isNavCurrent === 'function' ? app.isNavCurrent(navToken) : true);

  container.innerHTML = `
    <div class="page-container stats-page">
      <div class="page-header">
        <div>
          <h1 class="page-title">观影报告</h1>
          <p class="page-subtitle">基于本地 SQLite 追番与播放时长数据，实时生成你的看番热力图与品味画像</p>
        </div>
        <div class="stats-toolbar">
          <div class="segmented" id="stats-range-tabs">
            ${RANGE_OPTIONS.map(
              (r) =>
                `<button class="segmented-btn ${activeRange === r.id ? 'active' : ''}" data-range="${r.id}">${escapeHtml(r.label)}</button>`
            ).join('')}
          </div>
          <button class="btn btn-sm" id="stats-enrich-btn" title="从 Bangumi 补全未缓存追番的题材标签与制作公司">
            ${icon('sparkles')} <span>补全题材标签</span>
          </button>
          <button class="btn btn-primary btn-sm" id="stats-export-card-btn" title="生成高分辨率观影报告分享卡片 (.png)">
            ${icon('share')} <span>导出分享卡片</span>
          </button>
        </div>
      </div>

      <div id="stats-body-slot">
        <div class="empty-state">
          <div class="empty-state-title">正在生成你的观影报告…</div>
        </div>
      </div>
    </div>
  `;

  const bodySlot = container.querySelector('#stats-body-slot');
  const rangeIndicator = initSlidingIndicator(container.querySelector('#stats-range-tabs'));

  async function loadAndRender({ enrich = false } = {}) {
    try {
      const data = await api.getStats(activeRange, enrich);
      if (!isCurrent()) return;
      latestData = data;
      renderStatsContent(data);
    } catch (err) {
      if (!isCurrent()) return;
      bodySlot.innerHTML = `
        <div class="empty-state">
          <div class="empty-state-title">统计数据加载失败</div>
          <div>${escapeHtml(err.message || '请稍后重试')}</div>
        </div>
      `;
    }
  }

  function renderStatsContent(data) {
    const {
      summary,
      persona,
      heatmap,
      monthlyTrend,
      timeOfDay,
      topTags,
      topStudios,
      scoreDistribution,
      sourceBreakdown,
      topAnime,
      meta,
    } = data;

    const statusTotal = STATUS_META.reduce((s, m) => s + Number(summary.statusCounts?.[m.key] || 0), 0);
    const maxSlotSec = Math.max(1, ...(timeOfDay?.slots || []).map((s) => s.watchedSec));
    const maxMonthMin = Math.max(1, ...(monthlyTrend || []).map((m) => m.watchedMinutes));
    const busiestLabel = summary.busiestDay
      ? `${summary.busiestDay.dateKey} (${formatDurationHuman(summary.busiestDay.watchedSec)})`
      : '暂无记录';

    bodySlot.innerHTML = `
      <!-- Persona Hero Banner -->
      <section class="stats-hero-banner">
        <div>
          <span class="stats-persona-badge">${icon('sparkles')} ${escapeHtml(persona?.badge || 'ANIME WRAPPED')}</span>
          <h2 class="stats-persona-title">${escapeHtml(persona?.title || '番剧漫游者')}</h2>
          <p class="stats-persona-sub">${escapeHtml(persona?.subtitle || '')}</p>
        </div>
        <div class="stats-hero-pills">
          <div class="stats-hero-stat">
            <div class="stats-hero-stat-val tabular">${summary.currentStreak} 天</div>
            <div class="stats-hero-stat-label">当前连续追番</div>
          </div>
          <div class="stats-hero-stat">
            <div class="stats-hero-stat-val tabular">${summary.longestStreak} 天</div>
            <div class="stats-hero-stat-label">最长连击纪录</div>
          </div>
          <div class="stats-hero-stat">
            <div class="stats-hero-stat-val tabular">${summary.activeDays} 天</div>
            <div class="stats-hero-stat-label">累计活跃天数</div>
          </div>
        </div>
      </section>

      <!-- 4 KPI Hero Cards -->
      <section class="stats-kpi-grid">
        <div class="stats-kpi-card">
          <div class="stats-kpi-label"><span>累计看番时长</span></div>
          <div class="stats-kpi-value tabular">${escapeHtml(formatDurationHuman(summary.totalWatchedSec))}</div>
          <div class="stats-kpi-sub tabular">日均 ${summary.avgDailyMinutes} 分钟 · 涉及 ${summary.uniqueAnimeWatched} 部番</div>
        </div>
        <div class="stats-kpi-card">
          <div class="stats-kpi-label"><span>观看剧集数</span></div>
          <div class="stats-kpi-value tabular">${summary.totalEpisodesTouched} <span style="font-size:14px;font-weight:500;color:var(--text-secondary)">集</span></div>
          <div class="stats-kpi-sub tabular">完整看完 ${summary.completedEpisodes} 集（进度 ≥ 85%）</div>
        </div>
        <div class="stats-kpi-card">
          <div class="stats-kpi-label"><span>补番完成率</span></div>
          <div class="stats-kpi-value tabular">${summary.completionRate}%</div>
          <div class="stats-kpi-sub tabular">看过 ${summary.statusCounts.completed} · 在看 ${summary.statusCounts.watching} · 想看 ${summary.statusCounts.plan}</div>
        </div>
        <div class="stats-kpi-card">
          <div class="stats-kpi-label"><span>追番平均评分</span></div>
          <div class="stats-kpi-value tabular" style="color:var(--gold)">${summary.avgScore > 0 ? `★ ${summary.avgScore.toFixed(2)}` : '—'}</div>
          <div class="stats-kpi-sub">${
            summary.highestRatedAnime
              ? `最高：${escapeHtml(summary.highestRatedAnime.title)} (${summary.highestRatedAnime.score})`
              : '加入收藏后自动统计 Bangumi 评分'
          }</div>
        </div>
      </section>

      <!-- 52-Week Activity Heatmap -->
      <section class="stats-panel">
        <div class="stats-panel-head">
          <div>
            <h3 class="stats-panel-title">看番活跃热力图（近 52 周）</h3>
            <div class="stats-heat-tooltip tabular" id="stats-heat-tooltip">将鼠标悬停在日期格上查看当日观影详情</div>
          </div>
          <div class="stats-heat-legend" aria-label="活跃度图例">
            <span>少</span>
            <span class="stats-heat-cell"></span>
            <span class="stats-heat-cell lv-1"></span>
            <span class="stats-heat-cell lv-2"></span>
            <span class="stats-heat-cell lv-3"></span>
            <span class="stats-heat-cell lv-4"></span>
            <span>多</span>
          </div>
        </div>
        ${buildHeatmapHtml(heatmap)}
        <div class="stats-heatmap-foot tabular">
          <span>区间内活跃：<strong>${summary.scopedActiveDays} 天</strong></span>
          <span>最肝的一天：<strong>${escapeHtml(busiestLabel)}</strong></span>
          <span>本地已保存题材元数据：<strong>${meta.cachedMetadataCount}/${meta.totalTrackedAnime} 部</strong></span>
        </div>
      </section>

      <!-- 2x2 Analytics Grid -->
      <section class="stats-grid-2">
        <!-- 1. Status Donut -->
        <div class="stats-panel">
          <div class="stats-panel-head">
            <h3 class="stats-panel-title">追番状态分布</h3>
            <span class="stats-panel-sub">点击任意分类前往「我的追番」</span>
          </div>
          <div class="stats-donut-layout">
            <div class="stats-donut-svg-wrap">
              ${buildDonutSvg(summary.statusCounts)}
              <div class="stats-donut-center">
                <div class="stats-donut-total tabular">${statusTotal}</div>
                <div class="stats-donut-caption">总收藏</div>
              </div>
            </div>
            <div class="stats-donut-legend">
              ${STATUS_META.map((st) => {
                const count = Number(summary.statusCounts?.[st.key] || 0);
                const pct = statusTotal > 0 ? Math.round((count / statusTotal) * 100) : 0;
                return `
                  <div class="stats-legend-row" data-jump-status="${st.key}" role="button" tabindex="0">
                    <span style="display:inline-flex;align-items:center;gap:8px;font-size:13px">
                      <span class="stats-legend-dot" style="background:${st.color}"></span>
                      <span>${st.label}</span>
                    </span>
                    <span class="tabular" style="font-size:12.5px;color:var(--text-secondary)">
                      <strong style="color:var(--text-primary)">${count}</strong> 部 · ${pct}%
                    </span>
                  </div>
                `;
              }).join('')}
            </div>
          </div>
        </div>

        <!-- 2. Time-of-Day Bars -->
        <div class="stats-panel">
          <div class="stats-panel-head">
            <h3 class="stats-panel-title">看番时段分布</h3>
            <span class="stats-panel-sub">${
              timeOfDay?.peakSlot?.watchedSec > 0
                ? `最活跃时段：${escapeHtml(timeOfDay.peakSlot.label)} (${escapeHtml(timeOfDay.peakSlot.sub)})`
                : '按播放记录自动统计'
            }</span>
          </div>
          <div class="stats-vbars">
            ${(timeOfDay?.slots || [])
              .map((slot) => {
                const heightPct = slot.watchedSec > 0 ? Math.max(8, Math.round((slot.watchedSec / maxSlotSec) * 100)) : 2;
                const isPeak = slot.watchedSec > 0 && slot.id === timeOfDay.peakSlot?.id;
                return `
                  <div class="stats-vbar-col${isPeak ? ' is-peak' : ''}" title="${escapeHtml(`${slot.label} (${slot.sub}) · ${slot.watchedMinutes} 分钟 · ${slot.episodes} 次播放`)}">
                    <span class="stats-vbar-val tabular">${slot.watchedMinutes > 0 ? `${slot.watchedMinutes}m` : '0'}</span>
                    <div class="stats-vbar-track">
                      <div class="stats-vbar-fill" style="height:${heightPct}%"></div>
                    </div>
                    <span class="stats-vbar-lbl">${escapeHtml(slot.label)}</span>
                    <span class="stats-vbar-sub tabular">${escapeHtml(slot.sub)}</span>
                  </div>
                `;
              })
              .join('')}
          </div>
        </div>

        <!-- 3. Top Genre Tags & Animation Studios -->
        <div class="stats-panel">
          <div class="stats-panel-head">
            <h3 class="stats-panel-title">偏好题材标签 & 制作公司</h3>
            <span class="stats-panel-sub">${
              meta.uncachedAnimeCount > 0 ? `还有 ${meta.uncachedAnimeCount} 部可点右上角补全` : '已覆盖全部追番元数据'
            }</span>
          </div>
          ${
            topTags.length === 0
              ? `<div class="stats-panel-sub" style="padding:18px 0">暂无已缓存的题材标签。点开番剧详情或点击右上角「补全题材标签」后即可生成偏好图谱。</div>`
              : `<div class="stats-hbar-list">
                   ${topTags
                     .slice(0, 8)
                     .map(
                       (t) => `
                       <div class="stats-hbar-row">
                         <span class="stats-hbar-name">${escapeHtml(t.tag)}</span>
                         <div class="stats-hbar-track"><div class="stats-hbar-fill" style="width:${Math.max(6, t.pct)}%"></div></div>
                         <span class="stats-hbar-meta tabular">${t.count} 权重</span>
                       </div>`
                     )
                     .join('')}
                 </div>`
          }
          ${
            topStudios.length > 0
              ? `<div class="stats-studio-chips">
                   ${topStudios
                     .map(
                       (st) =>
                         `<span class="stats-studio-chip"><span>${escapeHtml(st.studio)}</span><strong class="tabular">×${st.count}</strong></span>`
                     )
                     .join('')}
                 </div>`
              : ''
          }
        </div>

        <!-- 4. Score Distribution & Source Breakdown -->
        <div class="stats-panel">
          <div class="stats-panel-head">
            <h3 class="stats-panel-title">评分分布 & 常用动漫源</h3>
            <span class="stats-panel-sub">基于 Bangumi 评分与播放记录</span>
          </div>
          <div class="stats-hbar-list">
            ${(scoreDistribution || [])
              .map(
                (b) => `
                <div class="stats-hbar-row">
                  <span class="stats-hbar-name tabular">${escapeHtml(b.label)}</span>
                  <div class="stats-hbar-track"><div class="stats-hbar-fill gold" style="width:${b.count > 0 ? Math.max(6, b.pct) : 0}%"></div></div>
                  <span class="stats-hbar-meta tabular">${b.count} 部</span>
                </div>`
              )
              .join('')}
          </div>
          ${
            sourceBreakdown.length > 0
              ? `<div style="margin-top:14px;padding-top:12px;border-top:1px solid var(--border-hairline)">
                   <div class="stats-panel-sub" style="margin-bottom:8px">常用播放源（按已播集数）</div>
                   <div class="stats-hbar-list">
                     ${sourceBreakdown
                       .slice(0, 4)
                       .map(
                         (s) => `
                         <div class="stats-hbar-row">
                           <span class="stats-hbar-name">${escapeHtml(s.sourceName)}</span>
                           <div class="stats-hbar-track"><div class="stats-hbar-fill green" style="width:${Math.max(6, s.pct)}%"></div></div>
                           <span class="stats-hbar-meta tabular">${s.episodes} 集</span>
                         </div>`
                       )
                       .join('')}
                   </div>
                 </div>`
              : ''
          }
        </div>
      </section>

      <!-- 12-Month Watch Trend -->
      <section class="stats-panel">
        <div class="stats-panel-head">
          <h3 class="stats-panel-title">近 12 个月看番趋势</h3>
          <span class="stats-panel-sub">按月统计观看时长（分钟）与集数</span>
        </div>
        <div class="stats-vbars months-12">
          ${(monthlyTrend || [])
            .map((m) => {
              const hPct = m.watchedMinutes > 0 ? Math.max(8, Math.round((m.watchedMinutes / maxMonthMin) * 100)) : 2;
              const isPeak = m.watchedMinutes > 0 && m.watchedMinutes === maxMonthMin;
              return `
                <div class="stats-vbar-col${isPeak ? ' is-peak' : ''}" title="${escapeHtml(`${m.month} · ${m.watchedMinutes} 分钟 · ${m.episodes} 集`)}">
                  <span class="stats-vbar-val tabular">${m.watchedMinutes > 0 ? `${m.watchedMinutes}m` : ''}</span>
                  <div class="stats-vbar-track">
                    <div class="stats-vbar-fill" style="height:${hPct}%"></div>
                  </div>
                  <span class="stats-vbar-lbl">${escapeHtml(m.label)}</span>
                </div>
              `;
            })
            .join('')}
        </div>
      </section>

      <!-- Top Watched Anime -->
      <section class="stats-panel">
        <div class="stats-panel-head">
          <h3 class="stats-panel-title">最常看的番剧</h3>
          <span class="stats-panel-sub">按区间观看时长与集数排行</span>
        </div>
        ${
          topAnime.length === 0
            ? `<div class="empty-state" style="padding:28px 16px">
                 <div class="empty-state-title">当前时间区间暂无播放记录</div>
                 <div>前往「今日放送」或「搜索发现」开始看番，这里会自动记录你的高频番剧榜</div>
               </div>`
            : `<div class="stats-top-anime-grid">
                 ${topAnime
                   .map(
                     (a) => `
                     <div class="stats-top-card" data-open-anime="${escapeHtml(a.animeId)}" role="button" tabindex="0">
                       <img class="stats-top-poster" src="${escapeHtml(a.cover)}" alt="${escapeHtml(a.title)}" loading="lazy" decoding="async" />
                       <div class="stats-top-info">
                         <div class="stats-top-title">${escapeHtml(a.title)}</div>
                         <div class="stats-top-meta tabular">
                           已看 ${a.watchedEpisodes}${a.totalEpisodes > 0 ? `/${a.totalEpisodes}` : ''} 话 · ${escapeHtml(formatDurationHuman(a.watchedSec))}
                         </div>
                         <div class="stats-top-meta tabular" style="color:var(--text-tertiary)">
                           ${a.score > 0 ? `★ ${a.score.toFixed(1)} · ` : ''}${a.lastWatchedAt ? formatRelativeTime(a.lastWatchedAt) : ''}
                         </div>
                       </div>
                     </div>`
                   )
                   .join('')}
               </div>`
        }
      </section>
    `;

    // Bind heatmap tooltip hover
    const heatGrid = bodySlot.querySelector('#stats-heatmap-grid');
    const tipEl = bodySlot.querySelector('#stats-heat-tooltip');
    heatGrid?.addEventListener('mouseover', (e) => {
      const cell = e.target.closest('.stats-heat-cell');
      if (cell && tipEl) {
        tipEl.textContent = cell.getAttribute('data-heat-tip') || '';
      }
    });

    // Bind clickable donut legend -> library filtered view
    bodySlot.querySelectorAll('[data-jump-status]').forEach((row) => {
      const jump = () => {
        app.state.historyStack = [];
        app.navigate('library', { tab: 'favorites', status: row.getAttribute('data-jump-status') });
      };
      row.addEventListener('click', jump);
      row.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          jump();
        }
      });
    });

    // Bind clickable top anime cards -> detail view
    bodySlot.querySelectorAll('[data-open-anime]').forEach((card) => {
      const open = () => app.navigate('detail', { id: card.getAttribute('data-open-anime') });
      card.addEventListener('click', open);
      card.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          open();
        }
      });
    });

    applyStagger(bodySlot, '.stats-kpi-card', { stepMs: 28, maxItems: 4 });
    applyStagger(bodySlot, '.stats-panel', { stepMs: 36, maxItems: 8, className: 'stagger-row' });
    enhanceImageFade(bodySlot, '.stats-top-poster');
  }

  // Range tab switching
  container.querySelectorAll('#stats-range-tabs .segmented-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const next = btn.getAttribute('data-range');
      if (!next || next === activeRange) return;
      activeRange = next;
      app.state.statsRange = next;
      container.querySelectorAll('#stats-range-tabs .segmented-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      rangeIndicator.sync(true);
      loadAndRender({ enrich: false });
    });
  });

  // Enrich Bangumi tags button
  container.querySelector('#stats-enrich-btn')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    const span = btn.querySelector('span');
    btn.disabled = true;
    if (span) span.textContent = '补全中…';
    try {
      await loadAndRender({ enrich: true });
      showToast('已从 Bangumi 刷新追番题材与制作公司元数据');
    } finally {
      btn.disabled = false;
      if (span) span.textContent = '补全题材标签';
    }
  });

  // Export PNG share card button
  container.querySelector('#stats-export-card-btn')?.addEventListener('click', async () => {
    if (!latestData) return;
    const rangeLabel = RANGE_OPTIONS.find((r) => r.id === activeRange)?.label || '今年';
    try {
      await exportShareCardPng(latestData, rangeLabel);
      showToast('观影报告分享卡片 (.png) 已保存');
    } catch (err) {
      showToast(`导出失败：${err.message}`);
    }
  });

  await loadAndRender({ enrich: false });
}
