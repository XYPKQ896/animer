import { api } from '../../api.js';
import { showToast } from '../../components/toast.js';
import { FAV_STATUS_LABEL } from './playerTemplate.js';

export function createProgressFavoritesController(ctx) {
  const { container, animeId, anime, animeTitle, progressMap, playbackPrefs, dom, state } = ctx;
  const { video } = dom;
  let seekPersistTimer = null;

  function getProgressPayload() {
    if (!state.currentEpisode) return null;
    const pos = Number.isFinite(video.currentTime) ? Number(video.currentTime.toFixed(1)) : 0;
    const dur = Number.isFinite(video.duration) ? Number(video.duration.toFixed(1)) : 0;
    return {
      anime_id: animeId,
      episode_number: Number(state.currentEpisode.number),
      episode_title: state.currentEpisode.title || '',
      anime_title: anime.title || '',
      anime_title_cn: anime.titleCn || '',
      cover: anime.cover || '',
      source_id: state.currentSourceId || '',
      source_name: state.currentSourceName || '',
      route_name: state.currentRoutes[state.currentRouteIndex]?.name || '',
      stream_url: state.currentEpisode.url || '',
      position_sec: pos,
      duration_sec: dur,
    };
  }

  function syncPlayerFavButton() {
    const btn = container.querySelector('#player-fav-btn');
    if (!btn) return;
    btn.classList.toggle('is-fav-active', Boolean(state.playerFavRecord));
    btn.textContent = state.playerFavRecord
      ? `★ ${FAV_STATUS_LABEL[state.playerFavRecord.status] || '已追番'}`
      : '+ 追番';
  }

  function buildFavoritePayload(status) {
    return {
      anime_id: animeId,
      title: anime.title || state.playerFavRecord?.title || '',
      title_cn: anime.titleCn || state.playerFavRecord?.title_cn || '',
      cover: anime.cover || state.playerFavRecord?.cover || '',
      score: Number(anime.score || state.playerFavRecord?.score || 0),
      total_eps: Number(anime.totalEpisodes || state.playerFavRecord?.total_eps || 0),
      air_date: anime.airDate || state.playerFavRecord?.air_date || '',
      status,
    };
  }

  function isCurrentEpisodeFinale() {
    if (!state.currentEpisode) return false;
    const epNum = Number(state.currentEpisode.number || 0);
    const totalEps = Number(anime.totalEpisodes || state.playerFavRecord?.total_eps || 0);
    if (totalEps > 0 && epNum >= totalEps) return true;
    const routeEps = state.currentRoutes[state.currentRouteIndex]?.episodes || [];
    const maxRouteEp = routeEps.reduce((m, e) => Math.max(m, Number(e.number || 0)), 0);
    return totalEps === 0 && maxRouteEp >= 2 && epNum >= maxRouteEp && !ctx.streamFailover?.getNextEpisodeObj();
  }

  async function maybeAutoTrackFavoriteStatus(payload, { isEnded = false } = {}) {
    if (!playbackPrefs.autoTrackFavorites || !state.playerFavRecord || state.isDestroyed) return;
    const curStatus = state.playerFavRecord.status;

    // 1. Promote 'plan' or 'dropped' -> 'watching' after watching >= 15s
    if (
      !state.hasAutoPromotedWatching &&
      (curStatus === 'plan' || curStatus === 'dropped') &&
      (payload?.position_sec >= 15 || isEnded)
    ) {
      state.hasAutoPromotedWatching = true;
      try {
        const res = await api.upsertFavorite(buildFavoritePayload('watching'));
        if (!state.isDestroyed && res.item) {
          state.playerFavRecord = res.item;
          syncPlayerFavButton();
          showToast(`已自动将「${animeTitle}」更新为「在看」`);
        }
      } catch {
        // ignore non-critical status sync error
      }
      return;
    }

    // 2. Promote 'watching' -> 'completed' upon finishing the last episode (>=94% or ended)
    const nearEnd =
      isEnded ||
      (payload && payload.duration_sec > 30 && payload.position_sec / payload.duration_sec >= 0.94);
    if (!state.hasAutoMarkedCompleted && nearEnd && curStatus === 'watching' && isCurrentEpisodeFinale()) {
      state.hasAutoMarkedCompleted = true;
      try {
        const res = await api.upsertFavorite(buildFavoritePayload('completed'));
        if (!state.isDestroyed && res.item) {
          state.playerFavRecord = res.item;
          syncPlayerFavButton();
          showToast(`本季已看完，「${animeTitle}」已自动标记为「看过」`, { duration: 4200 });
        }
      } catch {
        // ignore non-critical status sync error
      }
    }
  }

  async function persistProgress(force = false) {
    if (state.isLocalMode) return;
    const payload = getProgressPayload();
    if (!payload) return;
    if (!force && Math.abs(payload.position_sec - state.lastSavedSec) < 2) return;
    state.lastSavedSec = payload.position_sec;
    progressMap.set(payload.episode_number, { ...payload, updated_at: Date.now() });
    try {
      await api.saveProgress(payload);
    } catch {
      // ignore transient save error
    }
    maybeAutoTrackFavoriteStatus(payload, { isEnded: false });
  }

  function persistProgressBeacon() {
    if (state.isLocalMode) return;
    const payload = getProgressPayload();
    if (payload && payload.position_sec > 0.5) {
      api.saveProgressBeacon(payload);
    }
  }

  function scheduleDebouncedProgressPersist() {
    clearTimeout(seekPersistTimer);
    seekPersistTimer = setTimeout(() => {
      if (!state.isDestroyed) persistProgress(true);
    }, 800);
  }

  container.querySelector('#player-fav-btn')?.addEventListener('click', async () => {
    try {
      if (state.playerFavRecord) {
        const prev = state.playerFavRecord;
        await api.deleteFavorite(animeId);
        state.playerFavRecord = null;
        syncPlayerFavButton();
        showToast(`已将「${animeTitle}」移出追番列表`, {
          duration: 4200,
          actionLabel: '撤销',
          onAction: async () => {
            try {
              const res = await api.upsertFavorite(buildFavoritePayload(prev.status || 'watching'));
              if (!state.isDestroyed && res.item) {
                state.playerFavRecord = res.item;
                syncPlayerFavButton();
              }
            } catch {
              // ignore
            }
          },
        });
      } else {
        const res = await api.upsertFavorite(buildFavoritePayload('watching'));
        state.playerFavRecord = res.item || buildFavoritePayload('watching');
        syncPlayerFavButton();
        showToast(`已将「${animeTitle}」加入「在看」`);
      }
    } catch (err) {
      showToast(`追番操作失败：${err.message}`);
    }
  });

  function destroy() {
    clearTimeout(seekPersistTimer);
    seekPersistTimer = null;
  }

  return {
    getProgressPayload,
    syncPlayerFavButton,
    buildFavoritePayload,
    isCurrentEpisodeFinale,
    maybeAutoTrackFavoriteStatus,
    persistProgress,
    persistProgressBeacon,
    scheduleDebouncedProgressPersist,
    destroy,
  };
}
