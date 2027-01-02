import { toLocalDateKey } from '../db/store.js';
import {
  extractStudiosFromInfobox,
  filterMeaningfulTags,
  normalizeSubjectMetaRecord,
} from '../utils/subjectMeta.js';

export { extractStudiosFromInfobox, filterMeaningfulTags, toLocalDateKey };

const TIME_SLOTS = [
  { id: 'dawn', label: '凌晨', sub: '00–05', hours: [0, 1, 2, 3, 4, 5] },
  { id: 'early', label: '清晨', sub: '06–08', hours: [6, 7, 8] },
  { id: 'morning', label: '上午', sub: '09–11', hours: [9, 10, 11] },
  { id: 'afternoon', label: '下午', sub: '12–17', hours: [12, 13, 14, 15, 16, 17] },
  { id: 'evening', label: '晚间', sub: '18–21', hours: [18, 19, 20, 21] },
  { id: 'night', label: '深夜', sub: '22–23', hours: [22, 23] },
];

function parseDateKeyToLocalDate(dateKey) {
  const [y, m, d] = String(dateKey || '').split('-').map(Number);
  if (!y || !m || !d) return null;
  return new Date(y, m - 1, d);
}

function addDaysToDateKey(dateKey, deltaDays) {
  const dt = parseDateKeyToLocalDate(dateKey);
  if (!dt) return '';
  dt.setDate(dt.getDate() + deltaDays);
  return toLocalDateKey(dt.getTime());
}

/**
 * Computes current streak (allowing today or yesterday as active tail),
 * longest historical streak, and total active days.
 */
export function computeStreaks(activeDateKeys, todayKey = toLocalDateKey(Date.now())) {
  const uniqueSorted = [...new Set((activeDateKeys || []).filter((k) => /^\d{4}-\d{2}-\d{2}$/.test(k)))].sort();
  if (uniqueSorted.length === 0) {
    return { currentStreak: 0, longestStreak: 0, activeDays: 0 };
  }

  let longest = 1;
  let run = 1;
  for (let i = 1; i < uniqueSorted.length; i++) {
    if (addDaysToDateKey(uniqueSorted[i - 1], 1) === uniqueSorted[i]) {
      run += 1;
      if (run > longest) longest = run;
    } else {
      run = 1;
    }
  }

  const activeSet = new Set(uniqueSorted);
  const yesterdayKey = addDaysToDateKey(todayKey, -1);
  let cursor = activeSet.has(todayKey) ? todayKey : activeSet.has(yesterdayKey) ? yesterdayKey : '';
  let current = 0;
  while (cursor && activeSet.has(cursor)) {
    current += 1;
    cursor = addDaysToDateKey(cursor, -1);
  }

  return {
    currentStreak: current,
    longestStreak: longest,
    activeDays: uniqueSorted.length,
  };
}

/**
 * Assigns a playful Anime Wrapped viewer archetype based on watching habits.
 */
export function classifyViewerPersona({
  hourSeconds = new Array(24).fill(0),
  weekendRatio = 0,
  completionRate = 0,
  totalHours = 0,
  avgScore = 0,
  longestStreak = 0,
} = {}) {
  const totalSec = hourSeconds.reduce((a, b) => a + Number(b || 0), 0);
  if (totalSec < 60 && totalHours < 0.02) {
    return {
      title: '番剧启程者',
      badge: 'NEW JOURNEY',
      subtitle: '开始播放第一集番剧后，这里将自动记录你的追番足迹与品味画像',
    };
  }

  const dawnNightSec = [22, 23, 0, 1, 2, 3, 4].reduce((s, h) => s + Number(hourSeconds[h] || 0), 0);
  const eveningSec = [18, 19, 20, 21].reduce((s, h) => s + Number(hourSeconds[h] || 0), 0);
  const middaySec = [11, 12, 13, 14].reduce((s, h) => s + Number(hourSeconds[h] || 0), 0);

  if (longestStreak >= 14) {
    return {
      title: '全勤追番大师',
      badge: `${longestStreak} 天连击`,
      subtitle: '稳定的每日看番节奏，新番旧番一网打尽的铁杆番剧爱好者',
    };
  }
  if (totalSec > 0 && dawnNightSec / totalSec >= 0.42) {
    return {
      title: '深夜修仙看番党',
      badge: 'NIGHT OWL',
      subtitle: '夜深人静才是沉浸入戏的最佳时刻，弹幕和片头曲陪你度过每一个夜晚',
    };
  }
  if (weekendRatio >= 0.58 && totalHours >= 2) {
    return {
      title: '周末一口气补番侠',
      badge: 'WEEKEND BINGER',
      subtitle: '平时攒着进度，一到周末直接连刷多集，最懂连续追更的爽感',
    };
  }
  if (completionRate >= 70 && totalHours >= 2) {
    return {
      title: '零坑完结守护者',
      badge: 'COMPLETIONIST',
      subtitle: '开过的番几乎都有始有终，从第 1 话坚持到最终话的高完成率玩家',
    };
  }
  if (avgScore >= 8.1) {
    return {
      title: '严选高分品鉴家',
      badge: 'CONNOISSEUR',
      subtitle: '偏好 Bangumi 口碑佳作，审美在线、专挑精品番剧细细品味',
    };
  }
  if (totalSec > 0 && middaySec / totalSec >= 0.35) {
    return {
      title: '午休下饭追番人',
      badge: 'LUNCHTIME FAN',
      subtitle: '吃饭配新番是每天最治愈的仪式感，轻松拿捏碎片时间',
    };
  }
  if (totalSec > 0 && eveningSec / totalSec >= 0.38) {
    return {
      title: '晚间黄金档追番人',
      badge: 'PRIME TIME',
      subtitle: '放学下班后的晚间黄金时段，就是你专属的二次元影院时间',
    };
  }
  return {
    title: '自由漫游看番家',
    badge: 'ANIME EXPLORER',
    subtitle: '随心切换新番与经典，按自己的节奏享受每一部好作品',
  };
}

function getRangeWindow(range, nowMs = Date.now()) {
  const now = new Date(nowMs);
  const todayKey = toLocalDateKey(nowMs);
  if (range === '7d') {
    const startDate = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 6);
    return { range: '7d', startKey: toLocalDateKey(startDate.getTime()), startMs: startDate.getTime(), days: 7, todayKey };
  }
  if (range === '30d') {
    const startDate = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 29);
    return { range: '30d', startKey: toLocalDateKey(startDate.getTime()), startMs: startDate.getTime(), days: 30, todayKey };
  }
  if (range === 'all') {
    return { range: 'all', startKey: '', startMs: 0, days: 0, todayKey };
  }
  const yearStart = new Date(now.getFullYear(), 0, 1);
  return {
    range: 'year',
    startKey: toLocalDateKey(yearStart.getTime()),
    startMs: yearStart.getTime(),
    days: Math.max(1, Math.floor((nowMs - yearStart.getTime()) / 86400000) + 1),
    todayKey,
  };
}

export function createStatsService(config, store, bangumiService = null, logger = null) {
  function loadPersistentSubjectMetaMap() {
    const map = new Map();
    if (typeof store.listSubjectMeta === 'function') {
      for (const row of store.listSubjectMeta()) {
        if (row?.anime_id) {
          map.set(String(row.anime_id), row);
        }
      }
    }

    // Passively backfill any legacy cached Bangumi subjects into persistent subject_meta
    // so subsequent "清空 API 缓存" or expired-row pruning never wipes Anime Wrapped charts.
    const entries =
      typeof store.listCacheEntriesByPrefix === 'function'
        ? store.listCacheEntriesByPrefix('bgm:subject:v2:')
        : [];
    for (const entry of entries) {
      const id = String(entry.cacheKey || '').replace(/^bgm:subject:v2:/, '');
      const payload = entry.payload;
      if (!id || !payload || typeof payload !== 'object') continue;
      const existing = map.get(id);
      const needsBackfill =
        !existing ||
        ((existing.tags?.length || 0) === 0 && Array.isArray(payload.tags) && payload.tags.length > 0) ||
        ((existing.studios?.length || 0) === 0 && Array.isArray(payload.infobox) && payload.infobox.length > 0);
      if (needsBackfill) {
        const normalized = normalizeSubjectMetaRecord({
          anime_id: id,
          title: payload.title || '',
          title_cn: payload.titleCn || payload.title || '',
          cover: payload.cover || '',
          score: payload.score || 0,
          total_eps: payload.totalEpisodes || 0,
          air_date: payload.airDate || '',
          tags: payload.tags || [],
          infobox: payload.infobox || [],
          updated_at: entry.updatedAt || Date.now(),
        });
        if (typeof store.upsertSubjectMeta === 'function') {
          const saved = store.upsertSubjectMeta({ ...normalized, _preserveUpdatedAt: true });
          if (saved) map.set(id, saved);
          else map.set(id, normalized);
        } else {
          map.set(id, normalized);
        }
      }
    }
    return map;
  }

  function hasMeaningfulMeta(meta) {
    if (!meta) return false;
    return (Array.isArray(meta.tags) && meta.tags.length > 0) || (Array.isArray(meta.studios) && meta.studios.length > 0);
  }

  async function enrichMissingSubjectMetadata(animeIds, metaMap, maxFetch = 10) {
    if (!bangumiService || typeof bangumiService.getSubjectDetail !== 'function') return 0;
    const missing = animeIds.filter((id) => /^\d+$/.test(id) && !hasMeaningfulMeta(metaMap.get(id))).slice(0, maxFetch);
    if (missing.length === 0) return 0;

    let fetched = 0;
    const concurrency = 3;
    let cursor = 0;
    const workers = Array.from({ length: Math.min(concurrency, missing.length) }, async () => {
      while (cursor < missing.length) {
        const idx = cursor++;
        const id = missing[idx];
        try {
          const detail = await bangumiService.getSubjectDetail(id);
          if (detail) {
            const stored = typeof store.getSubjectMeta === 'function' ? store.getSubjectMeta(id) : null;
            if (stored) {
              metaMap.set(id, stored);
            } else {
              const norm = normalizeSubjectMetaRecord({ ...detail, anime_id: id });
              const saved = typeof store.upsertSubjectMeta === 'function' ? store.upsertSubjectMeta(norm) : norm;
              metaMap.set(id, saved || norm);
            }
            fetched += 1;
          }
        } catch {
          // ignore offline or rate-limited subjects
        }
      }
    });
    await Promise.all(workers);
    return fetched;
  }

  async function getWatchStats({ range = 'year', enrich = false, nowMs = Date.now() } = {}) {
    const normalizedRange = ['7d', '30d', 'year', 'all'].includes(range) ? range : 'year';
    const windowInfo = getRangeWindow(normalizedRange, nowMs);

    const favorites = store.listFavorites('all') || [];
    const allHistory = typeof store.listAllHistory === 'function' ? store.listAllHistory() : store.listHistory(200, false);
    const rawActivity = typeof store.listWatchActivity === 'function' ? store.listWatchActivity() : [];

    const favById = new Map();
    const trackedIdSet = new Set();
    for (const fav of favorites) {
      const id = String(fav.anime_id);
      favById.set(id, fav);
      trackedIdSet.add(id);
    }
    for (const row of allHistory) {
      trackedIdSet.add(String(row.anime_id));
    }

    const cachedSubjects = loadPersistentSubjectMetaMap();
    if (enrich) {
      const enrichedCount = await enrichMissingSubjectMetadata([...trackedIdSet], cachedSubjects, 10);
      if (enrichedCount > 0) {
        logger?.info('stats', `Enriched ${enrichedCount} persistent Bangumi subject metadata records for watch stats`);
      }
    }

    // Merge real incremental watch_activity with retroactive watch_history entries
    // for legacy episodes that have no watch_activity rows yet (preventing double counting).
    const activityEpisodeKeys = new Set();
    const mergedActivity = [];
    for (const act of rawActivity) {
      const sec = Math.max(0, Number(act.watched_sec || 0));
      if (sec <= 0) continue;
      activityEpisodeKeys.add(`${act.anime_id}::${Number(act.episode_number)}`);
      mergedActivity.push({
        date_key: String(act.date_key),
        anime_id: String(act.anime_id),
        episode_number: Number(act.episode_number),
        watched_sec: sec,
        hour_bucket: Math.max(0, Math.min(23, Number(act.hour_bucket || 0))),
        updated_at: Number(act.updated_at || nowMs),
      });
    }

    for (const row of allHistory) {
      const epKey = `${row.anime_id}::${Number(row.episode_number)}`;
      if (activityEpisodeKeys.has(epKey)) continue;
      const pos = Math.max(0, Number(row.position_sec || 0));
      const dur = Math.max(0, Number(row.duration_sec || 0));
      const estSec = dur > 0 ? Math.min(dur, Math.max(pos, 60)) : Math.max(pos, 60);
      const ts = Number(row.updated_at || nowMs);
      mergedActivity.push({
        date_key: toLocalDateKey(ts),
        anime_id: String(row.anime_id),
        episode_number: Number(row.episode_number),
        watched_sec: estSec,
        hour_bucket: new Date(ts).getHours(),
        updated_at: ts,
      });
    }

    // Filter activity & history to requested range
    const scopedActivity = windowInfo.startKey
      ? mergedActivity.filter((a) => a.date_key >= windowInfo.startKey)
      : mergedActivity;
    const scopedHistory = windowInfo.startMs
      ? allHistory.filter((h) => Number(h.updated_at || 0) >= windowInfo.startMs)
      : allHistory;

    // 1. Summary KPIs
    let totalWatchedSec = 0;
    const scopedUniqueEpKeys = new Set();
    const scopedUniqueAnimeIds = new Set();
    const dailyMap = new Map(); // all-time daily map for heatmap & streaks
    const scopedDailyMap = new Map();
    const hourSeconds = new Array(24).fill(0);
    const hourEpisodes = new Array(24).fill(0);
    let weekendSec = 0;

    for (const act of mergedActivity) {
      const d = dailyMap.get(act.date_key) || { watchedSec: 0, epKeys: new Set() };
      d.watchedSec += act.watched_sec;
      d.epKeys.add(`${act.anime_id}::${act.episode_number}`);
      dailyMap.set(act.date_key, d);
    }

    for (const act of scopedActivity) {
      totalWatchedSec += act.watched_sec;
      scopedUniqueEpKeys.add(`${act.anime_id}::${act.episode_number}`);
      scopedUniqueAnimeIds.add(act.anime_id);

      const sd = scopedDailyMap.get(act.date_key) || { watchedSec: 0, epKeys: new Set() };
      sd.watchedSec += act.watched_sec;
      sd.epKeys.add(`${act.anime_id}::${act.episode_number}`);
      scopedDailyMap.set(act.date_key, sd);

      const hr = Math.max(0, Math.min(23, Number(act.hour_bucket || 0)));
      hourSeconds[hr] += act.watched_sec;
      hourEpisodes[hr] += 1;

      const dt = parseDateKeyToLocalDate(act.date_key);
      if (dt && (dt.getDay() === 0 || dt.getDay() === 6)) {
        weekendSec += act.watched_sec;
      }
    }

    let completedEpisodes = 0;
    for (const row of scopedHistory) {
      scopedUniqueEpKeys.add(`${row.anime_id}::${Number(row.episode_number)}`);
      scopedUniqueAnimeIds.add(String(row.anime_id));
      const pos = Number(row.position_sec || 0);
      const dur = Number(row.duration_sec || 0);
      if ((dur > 30 && pos / dur >= 0.85) || (dur === 0 && pos >= 1100)) {
        completedEpisodes += 1;
      }
    }

    const statusCounts = { watching: 0, plan: 0, completed: 0, dropped: 0 };
    const scoreValues = [];
    let highestRatedAnime = null;
    const scoreBuckets = [
      { key: '9+', label: '9.0+ 神作', min: 9, max: 11, count: 0 },
      { key: '8-9', label: '8.0–8.9 佳作', min: 8, max: 9, count: 0 },
      { key: '7-8', label: '7.0–7.9 良作', min: 7, max: 8, count: 0 },
      { key: '6-7', label: '6.0–6.9 尚可', min: 6, max: 7, count: 0 },
      { key: '<6', label: '< 6.0 其余', min: 0.01, max: 6, count: 0 },
    ];

    for (const fav of favorites) {
      if (fav.status in statusCounts) {
        statusCounts[fav.status] += 1;
      }
      const sc = Number(fav.score || 0);
      if (sc > 0) {
        scoreValues.push(sc);
        if (!highestRatedAnime || sc > highestRatedAnime.score) {
          highestRatedAnime = {
            animeId: String(fav.anime_id),
            title: fav.title_cn || fav.title || `番剧 #${fav.anime_id}`,
            score: Number(sc.toFixed(1)),
          };
        }
        const bucket = scoreBuckets.find((b) => sc >= b.min && sc < b.max);
        if (bucket) bucket.count += 1;
      }
    }

    const startedCount = statusCounts.completed + statusCounts.watching + statusCounts.dropped;
    const completionRate =
      startedCount > 0
        ? Math.round((statusCounts.completed / startedCount) * 100)
        : favorites.length > 0
          ? Math.round((statusCounts.completed / favorites.length) * 100)
          : 0;

    const avgScore =
      scoreValues.length > 0
        ? Number((scoreValues.reduce((a, b) => a + b, 0) / scoreValues.length).toFixed(2))
        : 0;

    const streakInfo = computeStreaks([...dailyMap.keys()], windowInfo.todayKey);

    let busiestDay = null;
    for (const [dateKey, info] of scopedDailyMap.entries()) {
      if (!busiestDay || info.watchedSec > busiestDay.watchedSec) {
        busiestDay = {
          dateKey,
          watchedSec: Math.round(info.watchedSec),
          watchedMinutes: Math.round(info.watchedSec / 60),
          episodes: info.epKeys.size,
        };
      }
    }

    const activeSpanDays =
      normalizedRange === 'all'
        ? Math.max(1, scopedDailyMap.size)
        : Math.max(1, windowInfo.days);
    const totalWatchedHours = Number((totalWatchedSec / 3600).toFixed(1));
    const avgDailyMinutes = Math.round(totalWatchedSec / 60 / activeSpanDays);

    // 2. Heatmap (52 weeks ending on today's week Saturday, or full trailing 364 days)
    const nowDate = new Date(nowMs);
    const todayMidnight = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate());
    const endDow = todayMidnight.getDay(); // 0=Sun..6=Sat
    const totalHeatmapDays = 52 * 7 + endDow + 1;
    const heatStart = new Date(todayMidnight.getTime());
    heatStart.setDate(heatStart.getDate() - (totalHeatmapDays - 1));

    const heatmapCells = [];
    let maxDaySec = 0;
    for (let i = 0; i < totalHeatmapDays; i++) {
      const dt = new Date(heatStart.getTime());
      dt.setDate(heatStart.getDate() + i);
      const dk = toLocalDateKey(dt.getTime());
      const info = dailyMap.get(dk);
      const sec = info ? Math.round(info.watchedSec) : 0;
      if (sec > maxDaySec) maxDaySec = sec;
      heatmapCells.push({
        dateKey: dk,
        watchedSec: sec,
        watchedMinutes: Math.round(sec / 60),
        episodes: info ? info.epKeys.size : 0,
        weekday: dt.getDay(),
        month: dt.getMonth() + 1,
        dayOfMonth: dt.getDate(),
        level: 0,
      });
    }
    const levelThreshold = Math.max(2400, maxDaySec); // 40+ min scales smoothly
    for (const cell of heatmapCells) {
      if (cell.watchedSec <= 0) cell.level = 0;
      else if (cell.watchedSec < levelThreshold * 0.22) cell.level = 1;
      else if (cell.watchedSec < levelThreshold * 0.48) cell.level = 2;
      else if (cell.watchedSec < levelThreshold * 0.78) cell.level = 3;
      else cell.level = 4;
    }

    // 3. Monthly Trend (trailing 12 months)
    const monthlyTrend = [];
    const monthTotals = new Map();
    for (const act of mergedActivity) {
      const ym = act.date_key.slice(0, 7);
      const m = monthTotals.get(ym) || { watchedSec: 0, epKeys: new Set() };
      m.watchedSec += act.watched_sec;
      m.epKeys.add(`${act.anime_id}::${act.episode_number}`);
      monthTotals.set(ym, m);
    }
    for (let offset = 11; offset >= 0; offset--) {
      const dt = new Date(nowDate.getFullYear(), nowDate.getMonth() - offset, 1);
      const ym = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}`;
      const info = monthTotals.get(ym);
      monthlyTrend.push({
        month: ym,
        label: `${dt.getMonth() + 1}月`,
        watchedMinutes: info ? Math.round(info.watchedSec / 60) : 0,
        episodes: info ? info.epKeys.size : 0,
      });
    }

    // 4. Time-of-Day Distribution (6 slots + peak)
    const timeOfDaySlots = TIME_SLOTS.map((slot) => {
      const sec = slot.hours.reduce((s, h) => s + hourSeconds[h], 0);
      const eps = slot.hours.reduce((s, h) => s + hourEpisodes[h], 0);
      return {
        id: slot.id,
        label: slot.label,
        sub: slot.sub,
        watchedSec: Math.round(sec),
        watchedMinutes: Math.round(sec / 60),
        episodes: eps,
        pct: totalWatchedSec > 0 ? Math.round((sec / totalWatchedSec) * 100) : 0,
      };
    });
    const peakSlot = [...timeOfDaySlots].sort((a, b) => b.watchedSec - a.watchedSec)[0] || timeOfDaySlots[0];

    // 5. Genre Tags & Animation Studios (from persistent subject_meta)
    const tagCounts = new Map();
    const studioCounts = new Map();
    let cachedMetadataCount = 0;

    for (const id of trackedIdSet) {
      const sub = cachedSubjects.get(id);
      if (!sub || !hasMeaningfulMeta(sub)) continue;
      cachedMetadataCount += 1;
      const weight = favById.get(id)?.status === 'completed' ? 2 : 1;
      const tags = filterMeaningfulTags(sub.tags || []).slice(0, 6);
      for (const t of tags) {
        tagCounts.set(t, (tagCounts.get(t) || 0) + weight);
      }
      const studios =
        Array.isArray(sub.studios) && sub.studios.length > 0
          ? sub.studios
          : extractStudiosFromInfobox(sub.infobox || []);
      for (const st of studios) {
        studioCounts.set(st, (studioCounts.get(st) || 0) + 1);
      }
    }

    const sortedTags = [...tagCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12);
    const maxTagWeight = sortedTags[0]?.[1] || 1;
    const topTags = sortedTags.map(([tag, count]) => ({
      tag,
      count,
      pct: Math.round((count / maxTagWeight) * 100),
    }));

    const topStudios = [...studioCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 8)
      .map(([studio, count]) => ({ studio, count }));

    // 6. Score Distribution & Playback Source Breakdown
    const ratedTotal = scoreValues.length || 1;
    const scoreDistribution = scoreBuckets.map((b) => ({
      key: b.key,
      label: b.label,
      count: b.count,
      pct: scoreValues.length > 0 ? Math.round((b.count / ratedTotal) * 100) : 0,
    }));

    const sourceMap = new Map();
    for (const row of scopedHistory) {
      const name = String(row.source_name || '').trim() || '未知动漫源';
      sourceMap.set(name, (sourceMap.get(name) || 0) + 1);
    }
    const totalSourceRows = scopedHistory.length || 1;
    const sourceBreakdown = [...sourceMap.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 6)
      .map(([sourceName, episodes]) => ({
        sourceName,
        episodes,
        pct: Math.round((episodes / totalSourceRows) * 100),
      }));

    // 7. Top Watched Anime
    const animeAgg = new Map();
    for (const act of scopedActivity) {
      const agg = animeAgg.get(act.anime_id) || {
        animeId: act.anime_id,
        watchedSec: 0,
        episodes: new Set(),
        lastWatchedAt: 0,
      };
      agg.watchedSec += act.watched_sec;
      agg.episodes.add(act.episode_number);
      if (act.updated_at > agg.lastWatchedAt) agg.lastWatchedAt = act.updated_at;
      animeAgg.set(act.anime_id, agg);
    }
    for (const row of scopedHistory) {
      const aid = String(row.anime_id);
      const agg = animeAgg.get(aid) || {
        animeId: aid,
        watchedSec: 0,
        episodes: new Set(),
        lastWatchedAt: 0,
      };
      agg.episodes.add(Number(row.episode_number));
      if (Number(row.updated_at || 0) > agg.lastWatchedAt) agg.lastWatchedAt = Number(row.updated_at || 0);
      if (!agg.title) agg.title = row.anime_title_cn || row.anime_title || '';
      if (!agg.cover) agg.cover = row.cover || '';
      animeAgg.set(aid, agg);
    }

    const topAnime = [...animeAgg.values()]
      .map((agg) => {
        const fav = favById.get(agg.animeId);
        const sub = cachedSubjects.get(agg.animeId);
        return {
          animeId: agg.animeId,
          title: fav?.title_cn || fav?.title || agg.title || sub?.title_cn || sub?.titleCn || sub?.title || `番剧 #${agg.animeId}`,
          cover: fav?.cover || agg.cover || sub?.cover || '/demo-upstream/posters/frieren.svg',
          score: Number(fav?.score || sub?.score || 0),
          status: fav?.status || '',
          watchedEpisodes: agg.episodes.size,
          totalEpisodes: Number(fav?.total_eps || sub?.total_eps || sub?.totalEpisodes || 0),
          watchedSec: Math.round(agg.watchedSec),
          watchedMinutes: Math.round(agg.watchedSec / 60),
          lastWatchedAt: agg.lastWatchedAt,
        };
      })
      .sort((a, b) => b.watchedSec - a.watchedSec || b.watchedEpisodes - a.watchedEpisodes || b.lastWatchedAt - a.lastWatchedAt)
      .slice(0, 8);

    // 8. Persona
    const weekendRatio = totalWatchedSec > 0 ? weekendSec / totalWatchedSec : 0;
    const persona = classifyViewerPersona({
      hourSeconds,
      weekendRatio,
      completionRate,
      totalHours: totalWatchedHours,
      avgScore,
      longestStreak: streakInfo.longestStreak,
    });

    const uncachedAnimeCount = [...trackedIdSet].filter((id) => /^\d+$/.test(id) && !hasMeaningfulMeta(cachedSubjects.get(id))).length;

    return {
      summary: {
        totalWatchedSec: Math.round(totalWatchedSec),
        totalWatchedHours,
        avgDailyMinutes,
        totalEpisodesTouched: scopedUniqueEpKeys.size,
        completedEpisodes,
        uniqueAnimeWatched: scopedUniqueAnimeIds.size,
        totalFavorites: favorites.length,
        statusCounts,
        completionRate,
        avgScore,
        highestRatedAnime,
        activeDays: streakInfo.activeDays,
        scopedActiveDays: scopedDailyMap.size,
        currentStreak: streakInfo.currentStreak,
        longestStreak: streakInfo.longestStreak,
        busiestDay,
      },
      persona,
      heatmap: heatmapCells,
      monthlyTrend,
      timeOfDay: {
        slots: timeOfDaySlots,
        peakSlot,
      },
      topTags,
      topStudios,
      scoreDistribution,
      sourceBreakdown,
      topAnime,
      meta: {
        range: normalizedRange,
        generatedAt: nowMs,
        cachedMetadataCount,
        totalTrackedAnime: trackedIdSet.size,
        uncachedAnimeCount,
      },
    };
  }

  return {
    getWatchStats,
  };
}
