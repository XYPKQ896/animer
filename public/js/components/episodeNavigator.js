import { escapeHtml } from '../api.js';

export const EPISODE_GROUP_THRESHOLD = 50;

/**
 * Splits episode lists into clean fixed-size range chunks while preserving
 * each item's original index in `episodes` so click/prefetch handlers remain exact.
 */
export function buildEpisodeGroups(episodes = [], { pageSize = EPISODE_GROUP_THRESHOLD, order = 'asc' } = {}) {
  const list = Array.isArray(episodes) ? episodes : [];
  const safePageSize = Math.max(10, Number(pageSize) || EPISODE_GROUP_THRESHOLD);
  const indexed = list.map((ep, origIndex) => ({ ep, origIndex }));
  const ordered = order === 'desc' ? [...indexed].reverse() : indexed;

  if (ordered.length <= safePageSize) {
    return [
      {
        groupIndex: 0,
        label: '全部',
        items: ordered,
      },
    ];
  }

  const groups = [];
  for (let start = 0; start < ordered.length; start += safePageSize) {
    const slice = ordered.slice(start, start + safePageSize);
    const firstEp = slice[0]?.ep;
    const lastEp = slice[slice.length - 1]?.ep;
    const firstNum = Number(firstEp?.number);
    const lastNum = Number(lastEp?.number);
    const useNumbers =
      Number.isFinite(firstNum) &&
      Number.isFinite(lastNum) &&
      firstNum > 0 &&
      lastNum > 0 &&
      (slice.length === 1 || firstNum !== lastNum);

    const startLbl = useNumbers ? firstNum : start + 1;
    const endLbl = useNumbers ? lastNum : start + slice.length;
    const label = slice.length === 1 ? `${startLbl}` : `${startLbl}–${endLbl}`;

    groups.push({
      groupIndex: groups.length,
      label,
      items: slice,
    });
  }
  return groups;
}

/**
 * Finds the group index containing a target episode number (defaults to 0).
 */
export function findGroupIndexForEpisode(groups = [], targetEpNum) {
  const target = Number(targetEpNum);
  if (!Number.isFinite(target) || target <= 0 || !Array.isArray(groups) || groups.length <= 1) {
    return 0;
  }
  const idx = groups.findIndex((g) => g.items.some((item) => Number(item.ep?.number) === target));
  return idx >= 0 ? idx : 0;
}

/**
 * Matches a user jump query ("752", "第752话", "ep 12", or title substring) against episodes.
 */
export function findEpisodeByJumpQuery(episodes = [], rawQuery = '') {
  const q = String(rawQuery || '').trim();
  if (!q || !Array.isArray(episodes) || episodes.length === 0) return null;

  // 1. Numeric extraction ("752", "第752话", "EP 12.5")
  const numMatch = /(?:第|ep\.?|e)?\s*(\d+(?:\.\d+)?)\s*(?:话|集)?$/i.exec(q);
  if (numMatch) {
    const targetNum = Number(numMatch[1]);
    if (Number.isFinite(targetNum)) {
      const exactIdx = episodes.findIndex((ep) => Number(ep?.number) === targetNum);
      if (exactIdx >= 0) return { ep: episodes[exactIdx], origIndex: exactIdx };
      // Fallback: 1-based ordinal position if episode numbers are non-contiguous
      const ordIdx = Math.round(targetNum) - 1;
      if (ordIdx >= 0 && ordIdx < episodes.length) {
        return { ep: episodes[ordIdx], origIndex: ordIdx };
      }
    }
  }

  // 2. Case-insensitive title substring match
  const low = q.toLowerCase();
  const titleIdx = episodes.findIndex((ep) => String(ep?.title || '').toLowerCase().includes(low));
  if (titleIdx >= 0) return { ep: episodes[titleIdx], origIndex: titleIdx };

  return null;
}

/**
 * Renders compact episode navigation controls (sort toggle, locate current,
 * quick jump input, and chunk range tabs for 50+ episode anime).
 */
export function renderEpisodeNavigatorHtml({
  totalCount = 0,
  groups = [],
  activeGroupIdx = 0,
  order = 'asc',
  compact = false,
  hasTarget = false,
  idPrefix = 'ep',
} = {}) {
  if (totalCount <= 12 && groups.length <= 1) return '';

  const showJump = totalCount > 24;
  const showGroups = groups.length > 1;
  const orderLabel = order === 'desc' ? '倒序' : '正序';
  const orderTitle = order === 'desc' ? '当前倒序（最新在前），点击切回正序' : '当前正序，点击切换倒序';

  return `
    <div class="ep-nav-wrap${compact ? ' compact' : ''}">
      <div class="ep-nav-toolbar${compact ? ' compact' : ''}">
        <div class="ep-nav-left">
          <button type="button" class="ep-nav-btn" id="${escapeHtml(idPrefix)}-order-btn" title="${escapeHtml(orderTitle)}">
            ${order === 'desc' ? '↓' : '↑'} ${orderLabel}
          </button>
          ${
            hasTarget
              ? `<button type="button" class="ep-nav-btn is-locate" id="${escapeHtml(idPrefix)}-locate-btn" title="自动定位并滚动到当前观看集数">定位当前</button>`
              : ''
          }
        </div>
        ${
          showJump
            ? `<div class="ep-jump-wrap">
                 <input type="text" id="${escapeHtml(idPrefix)}-jump-input" class="ep-jump-input tabular" placeholder="${compact ? '跳集 (如 125)' : '跳至集数 / 关键词…'}" autocomplete="off" />
                 <button type="button" class="ep-nav-btn" id="${escapeHtml(idPrefix)}-jump-btn">跳转</button>
               </div>`
            : ''
        }
      </div>
      ${
        showGroups
          ? `<div class="ep-group-tabs" id="${escapeHtml(idPrefix)}-group-tabs" role="tablist" aria-label="剧集分卷区间">
               ${groups
                 .map(
                   (g) => `
                   <button type="button" class="ep-group-tab tabular${g.groupIndex === activeGroupIdx ? ' active' : ''}" data-ep-group="${g.groupIndex}" role="tab" aria-selected="${g.groupIndex === activeGroupIdx ? 'true' : 'false'}">
                     ${escapeHtml(g.label)}
                   </button>`
                 )
                 .join('')}
             </div>`
          : ''
      }
    </div>
  `;
}
