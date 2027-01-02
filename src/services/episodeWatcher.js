const WATCH_CONCURRENCY = 2;
const STARTUP_DELAY_MS = 120 * 1000;
const MAX_PENDING_QUEUE = 40;

/**
 * Pure helper: extracts the highest episode number from a source's route list.
 * Prefers the user's bound route name when available.
 */
export function extractLatestEpisodeFromRoutes(routes = [], preferredRouteName = '') {
  const list = Array.isArray(routes) ? routes : [];
  if (list.length === 0) return null;

  const cleanPref = String(preferredRouteName || '').trim();
  const preferred = cleanPref ? list.find((r) => String(r?.name || '').trim() === cleanPref) : null;
  const searchRoutes = preferred && Array.isArray(preferred.episodes) && preferred.episodes.length > 0 ? [preferred] : list;

  let best = null;
  for (const route of searchRoutes) {
    const eps = Array.isArray(route?.episodes) ? route.episodes : [];
    for (const ep of eps) {
      const num = Number(ep?.number);
      if (!Number.isFinite(num) || num <= 0) continue;
      if (!best || num > best.latestEpisode) {
        best = {
          latestEpisode: num,
          latestEpisodeTitle: String(ep?.title || `第 ${num} 话`),
          routeName: String(route?.name || ''),
        };
      }
    }
  }
  return best;
}

/**
 * Pure helper: computes deduplicated notification & badge state for one anime.
 * - First scan: if user already watched past 0 and detected > maxWatched, notify;
 *   otherwise record silent baseline so adding finished shows never spams alerts.
 * - Subsequent scans: only notify if detectedEpisode strictly exceeds
 *   max(prevState.last_notified_episode, prevState.latest_episode, maxWatchedEpisode).
 */
export function evaluateWatchCheckResult({
  prevState = null,
  maxWatchedEpisode = 0,
  detectedEpisode = 0,
  detectedTitle = '',
  now = Date.now(),
} = {}) {
  const detected = Math.max(0, Number(detectedEpisode || 0) || 0);
  const watched = Math.max(0, Number(maxWatchedEpisode || 0) || 0);
  if (detected <= 0) {
    return {
      shouldNotify: false,
      latestEpisode: prevState ? Number(prevState.latest_episode || 0) : 0,
      latestEpisodeTitle: prevState ? String(prevState.latest_episode_title || '') : '',
      lastNotifiedEpisode: prevState ? Number(prevState.last_notified_episode || 0) : 0,
      unseenCount: prevState ? Number(prevState.unseen_count || 0) : 0,
      lastNotifiedAt: prevState ? Number(prevState.last_notified_at || 0) : 0,
    };
  }

  const title = String(detectedTitle || `第 ${detected} 话`);

  if (!prevState) {
    if (watched > 0 && detected > watched) {
      return {
        shouldNotify: true,
        latestEpisode: detected,
        latestEpisodeTitle: title,
        lastNotifiedEpisode: detected,
        unseenCount: Math.max(1, Math.floor(detected - watched)),
        lastNotifiedAt: now,
      };
    }
    return {
      shouldNotify: false,
      latestEpisode: detected,
      latestEpisodeTitle: title,
      lastNotifiedEpisode: detected,
      unseenCount: 0,
      lastNotifiedAt: 0,
    };
  }

  const prevLatest = Math.max(0, Number(prevState.latest_episode || 0));
  const prevNotified = Math.max(0, Number(prevState.last_notified_episode || 0));
  const baseline = Math.max(prevLatest, prevNotified, watched);

  if (detected > baseline) {
    const refBase = Math.max(prevNotified, watched);
    const nextUnseen = Math.max(
      Number(prevState.unseen_count || 0) + Math.max(1, Math.floor(detected - baseline)),
      Math.max(1, Math.floor(detected - refBase))
    );
    return {
      shouldNotify: true,
      latestEpisode: detected,
      latestEpisodeTitle: title,
      lastNotifiedEpisode: detected,
      unseenCount: nextUnseen,
      lastNotifiedAt: now,
    };
  }

  // Already up to date or already notified — keep existing unseen_count unless user caught up
  const stillUnseen = watched >= prevLatest ? 0 : Math.max(0, Number(prevState.unseen_count || 0));
  return {
    shouldNotify: false,
    latestEpisode: Math.max(prevLatest, detected),
    latestEpisodeTitle: detected >= prevLatest ? title : String(prevState.latest_episode_title || title),
    lastNotifiedEpisode: Math.max(prevNotified, detected),
    unseenCount: stillUnseen,
    lastNotifiedAt: Number(prevState.last_notified_at || 0),
  };
}

export function createEpisodeWatcherService(config, store, sourceManager, bangumiService, logger) {
  let runningPromise = null;
  let startupTimer = null;
  let intervalTimer = null;
  const pendingNotifications = []; // { id, animeId, animeTitle, cover, episode, episodeTitle, sourceId, sourceName, routeName, title, subtitle, body, detectedAt }
  const queuedKeys = new Set();

  function enqueueNotification(item) {
    const key = `${item.animeId}:${item.episode}`;
    if (queuedKeys.has(key)) return;
    queuedKeys.add(key);
    pendingNotifications.push(item);
    while (pendingNotifications.length > MAX_PENDING_QUEUE) {
      const dropped = pendingNotifications.shift();
      if (dropped) queuedKeys.delete(`${dropped.animeId}:${dropped.episode}`);
    }
  }

  async function resolveLatestForFavorite(fav, enabledSourceMap) {
    const animeId = String(fav.anime_id);
    const binding = typeof store.getAnimeSourceBinding === 'function' ? store.getAnimeSourceBinding(animeId) : null;

    if (binding && binding.source_id && binding.candidate_id && enabledSourceMap.has(binding.source_id)) {
      try {
        const det = await sourceManager.getSourceDetail(binding.source_id, binding.candidate_id);
        const latest = extractLatestEpisodeFromRoutes(det?.routes || [], binding.route_name || '');
        if (latest) {
          return {
            sourceId: binding.source_id,
            sourceName: det?.sourceName || binding.source_name || binding.source_id,
            ...latest,
          };
        }
      } catch {
        // fall through to smart match if bound source temporarily failed
      }
    }

    const match = await sourceManager.smartMatchAcrossSources({
      animeId,
      titleCn: fav.title_cn || '',
      title: fav.title || '',
      airDate: fav.air_date || '',
      autoFallback: false,
    });
    const rec = match?.recommended;
    if (!rec || !rec.sourceId || !rec.candidateId || Number(rec.score || 0) < 0.45) {
      return null;
    }
    const srcRes = (match.results || []).find((r) => r.sourceId === rec.sourceId);
    const cand = srcRes?.items?.[rec.candidateIndex] || srcRes?.items?.[0];
    let routes = Array.isArray(cand?.routes) && cand.routes.length > 0 ? cand.routes : null;
    if (!routes) {
      const det = await sourceManager.getSourceDetail(rec.sourceId, rec.candidateId);
      routes = det?.routes || [];
    }
    const latest = extractLatestEpisodeFromRoutes(routes, rec.routeName || '');
    if (!latest) return null;
    return {
      sourceId: rec.sourceId,
      sourceName: rec.sourceName || rec.sourceId,
      ...latest,
    };
  }

  async function checkNow({ force = false, animeIds = null, perAnimeCooldownMs = null } = {}) {
    if (runningPromise) return runningPromise;

    runningPromise = (async () => {
      const settings = store.getSettings();
      const intervalMinutes = Math.max(30, Math.min(1440, Number(settings.episodeWatchIntervalMinutes || 120) || 120));
      const defaultCooldown = Math.min(15 * 60 * 1000, Math.floor((intervalMinutes * 60 * 1000) / 2));
      const cooldownMs =
        perAnimeCooldownMs !== null && Number.isFinite(Number(perAnimeCooldownMs))
          ? Math.max(0, Number(perAnimeCooldownMs))
          : defaultCooldown;

      const enabledSources = sourceManager.listSources().filter((s) => s.enabled);
      const enabledSourceMap = new Map(enabledSources.map((s) => [s.id, s]));

      let watching = store.listFavorites('watching');
      if (Array.isArray(animeIds) && animeIds.length > 0) {
        const allowSet = new Set(animeIds.map((id) => String(id)));
        watching = watching.filter((f) => allowSet.has(String(f.anime_id)));
      }

      // Prioritize shows airing today (cached Bangumi calendar best-effort)
      const todayAiringIds = new Set();
      try {
        const cal = await bangumiService?.getCalendar?.(false);
        const day = new Date().getDay();
        const todayId = day === 0 ? 7 : day;
        for (const d of cal?.days || []) {
          if (Number(d?.weekday?.id) === todayId) {
            for (const it of d.items || []) todayAiringIds.add(String(it.id));
          }
        }
      } catch {
        // calendar hint is optional
      }

      watching.sort((a, b) => {
        const aToday = todayAiringIds.has(String(a.anime_id)) ? 1 : 0;
        const bToday = todayAiringIds.has(String(b.anime_id)) ? 1 : 0;
        if (aToday !== bToday) return bToday - aToday;
        return Number(b.updated_at || 0) - Number(a.updated_at || 0);
      });

      const now = Date.now();
      let checkedCount = 0;
      let skippedCount = 0;
      let errorCount = 0;
      const newUpdates = [];
      let nextIdx = 0;

      async function worker() {
        while (nextIdx < watching.length) {
          const fav = watching[nextIdx++];
          const animeId = String(fav.anime_id);
          const prev = store.getEpisodeWatchState(animeId);
          if (!force && prev && prev.last_checked_at > 0 && now - prev.last_checked_at < cooldownMs) {
            skippedCount += 1;
            continue;
          }

          checkedCount += 1;
          try {
            const found = await resolveLatestForFavorite(fav, enabledSourceMap);
            if (!found) {
              if (prev) {
                store.upsertEpisodeWatchState({ ...prev, last_checked_at: Date.now() });
              }
              continue;
            }

            const progressRows = store.getAnimeProgress(animeId) || [];
            const maxWatchedEpisode = progressRows.reduce((m, r) => Math.max(m, Number(r.episode_number || 0)), 0);
            const evalRes = evaluateWatchCheckResult({
              prevState: prev,
              maxWatchedEpisode,
              detectedEpisode: found.latestEpisode,
              detectedTitle: found.latestEpisodeTitle,
              now: Date.now(),
            });

            const animeTitle = fav.title_cn || fav.title || `番剧 #${animeId}`;
            store.upsertEpisodeWatchState({
              anime_id: animeId,
              anime_title: animeTitle,
              cover: fav.cover || '',
              source_id: found.sourceId,
              source_name: found.sourceName,
              route_name: found.routeName,
              latest_episode: evalRes.latestEpisode,
              latest_episode_title: evalRes.latestEpisodeTitle,
              last_notified_episode: evalRes.lastNotifiedEpisode,
              unseen_count: evalRes.unseenCount,
              last_checked_at: Date.now(),
              last_notified_at: evalRes.lastNotifiedAt,
            });

            if (evalRes.shouldNotify) {
              const notif = {
                id: `ep-update-${animeId}-${evalRes.latestEpisode}-${Date.now()}`,
                animeId,
                animeTitle,
                cover: fav.cover || '',
                episode: evalRes.latestEpisode,
                episodeTitle: evalRes.latestEpisodeTitle,
                sourceId: found.sourceId,
                sourceName: found.sourceName,
                routeName: found.routeName,
                title: `${animeTitle} 更新了`,
                subtitle: `第 ${evalRes.latestEpisode} 话已上架`,
                body: `来自「${found.sourceName}」，点击立即观看`,
                detectedAt: Date.now(),
              };
              newUpdates.push(notif);
              enqueueNotification(notif);
            }
          } catch (err) {
            errorCount += 1;
            logger?.warn?.('episodeWatcher', `Failed checking anime ${animeId}: ${err.message}`);
          }
        }
      }

      if (watching.length > 0 && enabledSources.length > 0) {
        const workers = Math.min(WATCH_CONCURRENCY, watching.length);
        await Promise.all(Array.from({ length: workers }, () => worker()));
      }

      const ranAt = Date.now();
      store.updateSettings({ episodeWatchLastRunAt: ranAt });

      const items = store.listEpisodeWatchStates();
      const unseenTotal = items.reduce((sum, it) => sum + (Number(it.unseen_count || 0) > 0 ? 1 : 0), 0);

      if (newUpdates.length > 0) {
        logger?.info?.(
          'episodeWatcher',
          `Detected ${newUpdates.length} new episode update(s) across ${checkedCount} checked watching anime`
        );
      }

      return {
        ranAt,
        checkedCount,
        skippedCount,
        errorCount,
        newUpdates,
        unseenTotal,
        items,
      };
    })().finally(() => {
      runningPromise = null;
    });

    return runningPromise;
  }

  function getStatus({ consume = false } = {}) {
    const settings = store.getSettings();
    const items = store.listEpisodeWatchStates();
    const unseenTotal = items.reduce((sum, it) => sum + (Number(it.unseen_count || 0) > 0 ? 1 : 0), 0);
    const outPending = consume ? pendingNotifications.splice(0, pendingNotifications.length) : [...pendingNotifications];
    if (consume) {
      for (const p of outPending) {
        queuedKeys.delete(`${p.animeId}:${p.episode}`);
      }
    }
    return {
      enabled: settings.episodeWatchEnabled !== false,
      intervalMinutes: Math.max(30, Math.min(1440, Number(settings.episodeWatchIntervalMinutes || 120) || 120)),
      lastRunAt: Number(settings.episodeWatchLastRunAt || 0),
      running: Boolean(runningPromise),
      unseenTotal,
      items,
      pendingNotifications: outPending,
    };
  }

  function markSeen(animeId, seenEpisode = null) {
    const cleanId = String(animeId || '').trim();
    const updated = store.markEpisodeWatchSeen(cleanId, seenEpisode);
    for (let i = pendingNotifications.length - 1; i >= 0; i--) {
      if (pendingNotifications[i].animeId === cleanId) {
        queuedKeys.delete(`${cleanId}:${pendingNotifications[i].episode}`);
        pendingNotifications.splice(i, 1);
      }
    }
    const items = store.listEpisodeWatchStates();
    const unseenTotal = items.reduce((sum, it) => sum + (Number(it.unseen_count || 0) > 0 ? 1 : 0), 0);
    return { ok: true, item: updated, unseenTotal };
  }

  function clearTimers() {
    if (startupTimer) {
      clearTimeout(startupTimer);
      startupTimer = null;
    }
    if (intervalTimer) {
      clearInterval(intervalTimer);
      intervalTimer = null;
    }
  }

  function reschedule() {
    clearTimers();
    const settings = store.getSettings();
    if (settings.episodeWatchEnabled === false) return;

    const intervalMinutes = Math.max(30, Math.min(1440, Number(settings.episodeWatchIntervalMinutes || 120) || 120));
    const intervalMs = intervalMinutes * 60 * 1000;
    const lastRunAt = Number(settings.episodeWatchLastRunAt || 0);

    if (!lastRunAt || Date.now() - lastRunAt >= intervalMs) {
      startupTimer = setTimeout(() => {
        startupTimer = null;
        checkNow({ force: false }).catch((err) => {
          logger?.warn?.('episodeWatcher', `Scheduled startup watch check failed: ${err.message}`);
        });
      }, STARTUP_DELAY_MS);
      startupTimer?.unref?.();
    }

    intervalTimer = setInterval(() => {
      checkNow({ force: false }).catch((err) => {
        logger?.warn?.('episodeWatcher', `Scheduled periodic watch check failed: ${err.message}`);
      });
    }, intervalMs);
    intervalTimer?.unref?.();
  }

  function close() {
    clearTimers();
  }

  return {
    checkNow,
    getStatus,
    markSeen,
    reschedule,
    close,
  };
}
