import { api, escapeHtml, formatBytes, formatTime } from '../../api.js';
import { showToast } from '../../components/toast.js';
import { attachMediaStream } from '../../player/hlsEngine.js';
import { parseAnimeFilename } from '../../utils/localMediaParser.js';
import { extractAliasesFromInfobox, makeRouteKey } from './playerTemplate.js';

const MAX_AUTO_FAILOVER_HOPS = 4;
const STARTUP_TIMEOUT_MS = 12000;

export function createStreamFailoverController(ctx) {
  const { container, app, animeId, anime, animeTitle, session, settings, progressMap, srConfig, audioConfig, dom, state } = ctx;
  const { stage, video, skipOpFloatingBtn } = dom;
  let startupTimeoutTimer = null;
  let offlinePollTimer = null;
  let localObjectUrl = null;

  function clearStartupTimeout() {
    clearTimeout(startupTimeoutTimer);
    startupTimeoutTimer = null;
  }

  function clearOfflinePoll() {
    clearTimeout(offlinePollTimer);
    offlinePollTimer = null;
  }

  function revokeLocalObjectUrl() {
    if (localObjectUrl) {
      try {
        URL.revokeObjectURL(localObjectUrl);
      } catch {
        // ignore
      }
      localObjectUrl = null;
    }
  }

  function syncOfflineButton() {
    const btn = container.querySelector('#player-offline-cache-btn');
    const lbl = container.querySelector('#player-offline-cache-label');
    if (!btn || !lbl) return;
    if (state.isLocalMode || !state.currentEpisode) {
      btn.classList.add('hidden');
      return;
    }
    btn.classList.remove('hidden');
    const rec = state.offlineMap?.get(Number(state.currentEpisode.number)) || null;
    btn.classList.remove('is-fav-active');
    if (rec?.status === 'ready') {
      btn.classList.add('is-fav-active');
      lbl.textContent = `已离线 (${formatBytes(rec.downloaded_bytes || rec.total_bytes || 0)})`;
      btn.title = '已离线缓存，点击管理或删除本集缓存';
    } else if (rec?.status === 'downloading') {
      lbl.textContent = `缓存中 ${rec.progressPct || 0}%`;
      btn.title = '点击取消正在进行的离线缓存';
    } else {
      lbl.textContent = '离线缓存';
      btn.title = '离线缓存当前剧集与弹幕，无网也可流畅观看';
    }
  }

  async function refreshOfflineMap() {
    if (state.isDestroyed || state.isLocalMode || !animeId) return;
    try {
      const res = await api.listOfflineEpisodes(animeId);
      if (state.isDestroyed) return;
      const nextMap = new Map();
      let hasDownloading = false;
      for (const item of res.items || []) {
        nextMap.set(Number(item.episode_number), item);
        if (item.status === 'downloading') hasDownloading = true;
      }
      state.offlineMap = nextMap;
      syncOfflineButton();
      if (state.activeSideTab === 'episodes') {
        ctx.sidePanel?.renderSidePanel();
      }
      clearOfflinePoll();
      if (hasDownloading) {
        offlinePollTimer = setTimeout(() => {
          refreshOfflineMap();
        }, 1200);
      }
    } catch {
      // ignore transient poll error
    }
  }

  container.querySelector('#player-offline-cache-btn')?.addEventListener('click', async () => {
    if (state.isLocalMode || !state.currentEpisode) return;
    const epNum = Number(state.currentEpisode.number);
    const existing = state.offlineMap?.get(epNum);
    if (existing?.status === 'downloading') {
      try {
        await api.cancelOfflineDownload(existing.cache_id);
        showToast('已取消当前剧集离线缓存');
        await refreshOfflineMap();
      } catch (err) {
        showToast(`取消缓存失败：${err.message}`);
      }
      return;
    }
    if (existing?.status === 'ready') {
      showToast(`第 ${epNum} 话已离线缓存（${formatBytes(existing.downloaded_bytes || existing.total_bytes || 0)}）`, {
        duration: 4500,
        actionLabel: '删除缓存',
        onAction: async () => {
          try {
            await api.deleteOfflineEpisode(existing.cache_id);
            showToast('已删除该集离线缓存');
            await refreshOfflineMap();
          } catch (err) {
            showToast(`删除失败：${err.message}`);
          }
        },
      });
      return;
    }
    if (!state.currentStream?.rawUrl && !(state.currentSourceId && state.currentEpisode?.url)) {
      showToast('请等待当前视频流解析完成后再缓存');
      return;
    }
    try {
      const res = await api.startOfflineDownload({
        animeId,
        episodeNumber: epNum,
        animeTitle,
        episodeTitle: state.currentEpisode.title || `第 ${epNum} 话`,
        cover: anime.cover || '',
        sourceId: state.currentSourceId || '',
        sourceName: state.currentSourceName || '',
        episodeUrl: state.currentEpisode.url || '',
        rawUrl: state.currentStream?.rawUrl || '',
        streamType: state.currentStream?.type || '',
        headers: state.currentStream?.headers || {},
        danmakuComments:
          Array.isArray(state.danmakuData?.comments) && state.danmakuData.comments.length > 0
            ? state.danmakuData.comments
            : undefined,
      });
      if (res.item) {
        state.offlineMap.set(epNum, res.item);
        syncOfflineButton();
      }
      showToast(`已开始离线缓存第 ${epNum} 话（含弹幕）`);
      clearOfflinePoll();
      offlinePollTimer = setTimeout(() => refreshOfflineMap(), 900);
    } catch (err) {
      showToast(`启动离线缓存失败：${err.message}`);
    }
  });

  function resetFailoverState(epNum = null) {
    clearStartupTimeout();
    state.isFailovering = false;
    state.failoverState = {
      epNum: epNum !== null ? Number(epNum) : null,
      triedKeys: new Set(),
      failedKeys: new Set(),
      attempts: 0,
      log: [],
    };
  }

  async function ensureRoutesForCandidate(sourceId, cand) {
    if (!cand) return [];
    if (Array.isArray(cand.routes) && cand.routes.length > 0) return cand.routes;
    const key = `${sourceId}::${cand.id}`;
    if (state.routeDetailCache.has(key)) return state.routeDetailCache.get(key);
    const det = await api.getSourceDetail(sourceId, cand.id);
    const routes = det.routes || [];
    state.routeDetailCache.set(key, routes);
    return routes;
  }

  async function findNextFailoverTarget(epNum) {
    const targetNum = Number(epNum);

    // Step A: Try other untried routes within the current source first (zero extra API calls)
    for (let rIdx = 0; rIdx < state.currentRoutes.length; rIdx++) {
      if (rIdx === state.currentRouteIndex) continue;
      const route = state.currentRoutes[rIdx];
      const rKey = makeRouteKey(state.currentSourceId, state.currentCandidateId, route?.name || '');
      if (state.failoverState.triedKeys.has(rKey)) continue;
      const eps = route?.episodes || [];
      const epMatch = eps.find((e) => Number(e.number) === targetNum);
      if (epMatch) {
        return {
          sourceId: state.currentSourceId,
          sourceName: state.currentSourceName,
          candidateId: state.currentCandidateId,
          candidateTitle: state.currentCandidateTitle,
          routes: state.currentRoutes,
          routeIndex: rIdx,
          episode: epMatch,
        };
      }
    }

    // Step B: Lazily populate allSourceMatches if empty (e.g. cold deep-link without prior match list)
    let matches = Array.isArray(session.allSourceMatches) ? session.allSourceMatches : [];
    if (matches.length <= 1) {
      try {
        const res = await api.smartMatchSources({
          animeId,
          titleCn: anime.titleCn || '',
          title: anime.title || '',
          aliases: extractAliasesFromInfobox(anime.infobox),
          airDate: anime.airDate || '',
        });
        if (Array.isArray(res.results) && res.results.length > 0) {
          matches = res.results;
          session.allSourceMatches = matches;
        }
      } catch {
        // continue with whatever matches we have
      }
    }

    // Pass 1: Prefer high/medium confidence matches (>= 0.42), Pass 2: remaining non-empty ok sources
    const viableSources = matches.filter((s) => s.ok && Array.isArray(s.items) && s.items.length > 0);
    const orderedSources = [
      ...viableSources.filter((s) => Number(s.bestScore ?? 1) >= 0.42),
      ...viableSources.filter((s) => Number(s.bestScore ?? 1) < 0.42),
    ];

    for (const src of orderedSources) {
      if (state.isDestroyed) return null;
      const cand = src.items[0];
      if (!cand) continue;
      let routes = [];
      try {
        routes = await ensureRoutesForCandidate(src.sourceId, cand);
      } catch {
        continue;
      }
      if (state.isDestroyed) return null;
      for (let rIdx = 0; rIdx < routes.length; rIdx++) {
        const route = routes[rIdx];
        const rKey = makeRouteKey(src.sourceId, String(cand.id || ''), route?.name || '');
        if (state.failoverState.triedKeys.has(rKey)) continue;
        const eps = route?.episodes || [];
        const epMatch = eps.find((e) => Number(e.number) === targetNum);
        if (epMatch) {
          return {
            sourceId: src.sourceId,
            sourceName: src.sourceName,
            candidateId: String(cand.id || ''),
            candidateTitle: cand.title || '',
            routes,
            routeIndex: rIdx,
            episode: epMatch,
          };
        }
      }
    }

    return null;
  }

  async function persistStickySourceBinding(sourceId, sourceName, candidateId, candidateTitle, routeName) {
    if (!sourceId || !candidateId) return;
    try {
      const res = await api.saveSourceBinding({
        animeId,
        sourceId,
        sourceName: sourceName || '',
        candidateId: String(candidateId),
        candidateTitle: candidateTitle || '',
        routeName: routeName || '',
      });
      if (!state.isDestroyed) {
        state.currentBinding = res.binding || null;
        session.binding = state.currentBinding;
      }
    } catch {
      // ignore non-critical binding failure
    }
  }

  async function handleStreamFailure(reason, { myLoadSeq, preserveTime = null, epObj = state.currentEpisode } = {}) {
    if (state.isDestroyed || myLoadSeq !== state.streamLoadSeq || state.isFailovering) return;
    clearStartupTimeout();

    if (state.currentSourceId && state.currentSourceId !== 'animer-builtin-demo' && !state.isLocalMode) {
      api.reportSourceFailure(state.currentSourceId, String(reason || '播放异常'));
    }

    const failedRouteName = state.currentRoutes[state.currentRouteIndex]?.name || '默认线路';
    const failedKey = makeRouteKey(state.currentSourceId, state.currentCandidateId, failedRouteName);
    state.failoverState.triedKeys.add(failedKey);
    state.failoverState.failedKeys.add(failedKey);
    state.failoverState.log.push({
      sourceId: state.currentSourceId,
      sourceName: state.currentSourceName || state.currentSourceId,
      routeName: failedRouteName,
      reason: String(reason || '播放异常'),
    });

    const keepTime =
      preserveTime !== null && preserveTime > 1
        ? preserveTime
        : Number.isFinite(video.currentTime) && video.currentTime > 1
          ? video.currentTime
          : state.lastAttemptResumeAt;

    if (state.autoFailoverEnabled && state.failoverState.attempts < MAX_AUTO_FAILOVER_HOPS && epObj) {
      state.isFailovering = true;
      ctx.controls?.showLoading(`当前线路异常（${reason}），正在自动查找备用线路/动漫源…`);
      let nextTarget = null;
      try {
        nextTarget = await findNextFailoverTarget(epObj.number);
      } finally {
        state.isFailovering = false;
      }
      if (state.isDestroyed || myLoadSeq !== state.streamLoadSeq) return;

      if (nextTarget) {
        state.failoverState.attempts += 1;
        state.currentSourceId = nextTarget.sourceId;
        state.currentSourceName = nextTarget.sourceName;
        state.currentCandidateId = nextTarget.candidateId;
        state.currentCandidateTitle = nextTarget.candidateTitle;
        state.currentRoutes = nextTarget.routes;
        state.currentRouteIndex = nextTarget.routeIndex;
        session.sourceId = state.currentSourceId;
        session.sourceName = state.currentSourceName;
        session.candidateId = state.currentCandidateId;
        session.candidateTitle = state.currentCandidateTitle;
        session.routes = state.currentRoutes;
        session.routeIndex = state.currentRouteIndex;

        const nextRouteName = state.currentRoutes[state.currentRouteIndex]?.name || '备用线路';
        ctx.controls?.showOsd(
          `自动容灾 (${state.failoverState.attempts}/${MAX_AUTO_FAILOVER_HOPS})：切换至 ${state.currentSourceName} · ${nextRouteName}`
        );
        await loadEpisodeStream(nextTarget.episode, { preserveTime: keepTime, isAutoFailover: true });
        return;
      }
    }

    // All failover options exhausted or auto-failover disabled
    ctx.controls?.hideLoading();
    const triedCount = state.failoverState.log.length;
    const summaryMsg =
      triedCount > 1
        ? `已尝试 ${triedCount} 条线路均失败（最近原因：${reason}）`
        : `${reason}`;

    container.querySelector('#player-stream-meta').innerHTML = `
      <span class="tag tag-err">播放异常</span>
      <span>${escapeHtml(summaryMsg)}</span>
      <button type="button" class="btn btn-sm" id="meta-open-sources-btn" style="height:24px;padding:0 8px;font-size:11.5px">手动换源</button>
    `;
    container.querySelector('#meta-open-sources-btn')?.addEventListener('click', () => ctx.sidePanel?.openSourcesSideTab());

    showToast(`播放失败：${summaryMsg}`, {
      duration: 6000,
      actionLabel: '打开换源',
      onAction: () => ctx.sidePanel?.openSourcesSideTab(),
    });

    if (state.activeSideTab === 'sources') {
      ctx.sidePanel?.renderSidePanel();
    }
  }

  async function loadEpisodeStream(epObj, { preserveTime = null, isAutoFailover = false } = {}) {
    if (!epObj) return;
    const myLoadSeq = ++state.streamLoadSeq;
    clearStartupTimeout();

    if (!isAutoFailover) {
      resetFailoverState(epObj.number);
      state.opSkippedThisEp = false;
      state.edAutoSkippedThisEp = false;
      ctx.controls?.clearEdSkipCountdown();
      skipOpFloatingBtn?.classList.add('hidden');
    }

    await ctx.progressFav?.persistProgress(true);
    if (state.isDestroyed || myLoadSeq !== state.streamLoadSeq) return;

    state.currentEpisode = epObj;
    state.lastSavedSec = -1;
    state.pendingSeekTarget = null;
    state.pendingSeekDelta = 0;
    state.lastTimeLabel = '';

    const activeRouteName = state.currentRoutes[state.currentRouteIndex]?.name || '默认线路';
    state.failoverState.epNum = Number(epObj.number);
    state.failoverState.triedKeys.add(makeRouteKey(state.currentSourceId, state.currentCandidateId, activeRouteName));

    const epTitle = epObj.title || `第 ${epObj.number} 话`;
    app.setTopbarTitle(`${animeTitle} · ${epTitle}`);
    container.querySelector('#player-title-text').textContent = `${animeTitle} — ${epTitle}`;
    ctx.controls?.showLoading(
      isAutoFailover
        ? `自动容灾切换至「${state.currentSourceName} · ${activeRouteName}」…`
        : `正在从「${state.currentSourceName}」解析流地址…`
    );

    if (state.streamController) {
      state.streamController.destroy();
      state.streamController = null;
    }

    // Compute resume position upfront so failure during resolve/attach still preserves timestamp
    const savedEntry = progressMap.get(Number(epObj.number));
    let resumeAt = 0;
    if (preserveTime !== null && preserveTime > 1) {
      resumeAt = preserveTime;
    } else if (savedEntry && savedEntry.position_sec > 2) {
      const nearEnd = savedEntry.duration_sec > 0 && savedEntry.position_sec >= savedEntry.duration_sec - 3;
      if (!nearEnd) resumeAt = savedEntry.position_sec;
    }
    state.lastAttemptResumeAt = resumeAt;

    try {
      const cachedOffline = !isAutoFailover ? state.offlineMap?.get(Number(epObj.number)) : null;
      let resolved;
      if (cachedOffline && cachedOffline.status === 'ready' && cachedOffline.playUrl) {
        state.currentOfflineCache = cachedOffline;
        resolved = {
          sourceId: state.currentSourceId,
          sourceName: cachedOffline.source_name || state.currentSourceName || '离线缓存',
          rawUrl: '',
          proxyPath: cachedOffline.playUrl,
          proxyUrl: `${window.location.origin}${cachedOffline.playUrl}`,
          type: cachedOffline.stream_type === 'hls' ? 'hls' : 'mp4',
          headers: {},
          quality: '离线缓存',
          isOffline: true,
          cacheId: cachedOffline.cache_id,
        };
      } else {
        state.currentOfflineCache = null;
        resolved = await api.resolveStream(state.currentSourceId, epObj.url);
      }
      if (state.isDestroyed || myLoadSeq !== state.streamLoadSeq) return;

      // For JS-rendered Kazumi play pages, leverage native macOS WKWebView sniffer when available
      if (resolved?.needsWebviewSniff && resolved.playPageUrl) {
        if (typeof window.__ANIMER_SNIFF_STREAM__ === 'function') {
          ctx.controls?.showLoading(`正在通过 macOS 原生 WebView 嗅探视频流…`);
          const sniffedUrl = await window.__ANIMER_SNIFF_STREAM__(resolved.playPageUrl, resolved.headers || {});
          if (state.isDestroyed || myLoadSeq !== state.streamLoadSeq) return;
          if (!sniffedUrl) {
            throw new Error('原生 WebView 嗅探超时');
          }
          const reg = await api.registerProxyStream({
            url: sniffedUrl,
            headers: resolved.headers || {},
            type: /\.m3u8/i.test(sniffedUrl) ? 'hls' : 'auto',
          });
          if (state.isDestroyed || myLoadSeq !== state.streamLoadSeq) return;
          resolved = {
            ...resolved,
            needsWebviewSniff: false,
            token: reg.token,
            rawUrl: sniffedUrl,
            proxyPath: reg.proxyPath,
            proxyUrl: reg.proxyUrl,
            type: reg.isHls ? 'hls' : 'mp4',
            quality: 'WebView 自动嗅探',
          };
        } else {
          throw new Error('该播放页需原生 WebView 嗅探');
        }
      }

      state.currentStream = resolved;
      syncOfflineButton();

      const routeName = state.currentRoutes[state.currentRouteIndex]?.name || '默认线路';
      const metaEl = container.querySelector('#player-stream-meta');
      metaEl.innerHTML = `
        <span class="tag tag-ok">${resolved.isOffline ? '离线缓存 · 零流量' : '本地代理 · 预读加速'}</span>
        <span class="tag tag-blue">${resolved.type === 'hls' ? 'HLS .m3u8' : 'MP4 直链'}</span>
        <span>${escapeHtml(resolved.isOffline ? (cachedOffline?.source_name || '本地磁盘') : `${state.currentSourceName} · ${routeName}`)}</span>
        ${resolved.quality && !resolved.isOffline ? `<span class="tag">${escapeHtml(resolved.quality)}</span>` : ''}
        ${isAutoFailover ? `<span class="tag tag-gold">自动容灾切换</span>` : ''}
        <button type="button" class="tag tag-purple sr-status-pill ${srConfig.mode === 'off' ? 'hidden' : ''}" id="player-sr-pill" title="点击调整 GPU 实时超分辨率设置">超分</button>
        <button type="button" class="tag tag-teal audio-status-pill ${ctx.mediaEffects?.isEnhancementRequested() ? '' : 'hidden'}" id="player-audio-pill" title="点击调整实时音质增强与均衡器">音质</button>
        <button type="button" class="tag tag-blue sub-status-pill hidden" id="player-subtitle-pill" title="点击调整外挂字幕轨道与时间轴偏移">字幕</button>
        <button type="button" class="tag dmk-status-pill" id="player-danmaku-pill" title="点击打开右侧弹幕面板与诊断">弹幕加载中…</button>
      `;
      metaEl.querySelector('#player-danmaku-pill')?.addEventListener('click', () => ctx.sidePanel?.openDanmakuSideTab());
      metaEl.querySelector('#player-sr-pill')?.addEventListener('click', (e) => {
        e.stopPropagation();
        ctx.mediaEffects?.openSuperResPopover();
      });
      metaEl.querySelector('#player-audio-pill')?.addEventListener('click', (e) => {
        e.stopPropagation();
        ctx.mediaEffects?.openAudioPopover();
      });
      metaEl.querySelector('#player-subtitle-pill')?.addEventListener('click', (e) => {
        e.stopPropagation();
        ctx.subtitles?.openSubtitlePopover();
      });
      ctx.sidePanel?.updateDanmakuStatusPill();
      ctx.mediaEffects?.updateSuperResUI();
      ctx.mediaEffects?.updateAudioUI(ctx.mediaEffects?.audioEngine?.getDebugState());
      ctx.subtitles?.updateSubtitleUI();

      const attached = await attachMediaStream(video, {
        url: resolved.proxyPath,
        type: resolved.type,
        useCdnHlsFallback: settings.useCdnHlsFallback !== false,
        startPosition: resumeAt,
        preferMseForAudio: Boolean(ctx.mediaEffects?.isEnhancementRequested()),
        onStatusChange: (kind, info) => {
          if (state.isDestroyed || myLoadSeq !== state.streamLoadSeq) return;
          if (kind === 'recovering') {
            ctx.controls?.showOsd(`网络波动，正在自动恢复播放 (${info.attempt}/${info.max})…`);
            ctx.controls?.scheduleBufferingOverlay(`网络波动，正在自动重连并恢复播放 (${info.attempt}/${info.max})…`);
          } else if (kind === 'engine-fallback' && info?.engine) {
            ctx.mediaEffects?.setStreamEngine(info.engine);
          }
        },
      });
      if (state.isDestroyed || myLoadSeq !== state.streamLoadSeq) {
        attached.destroy();
        return;
      }
      state.streamController = attached;
      ctx.mediaEffects?.setStreamEngine(attached.engine);

      // Startup watchdog: if metadata fails to arrive within 12s (dead CDN / hung socket), trigger failover
      startupTimeoutTimer = setTimeout(() => {
        if (state.isDestroyed || myLoadSeq !== state.streamLoadSeq) return;
        if (video.readyState < 1) {
          handleStreamFailure('视频流连接超时 (12s)', { myLoadSeq, preserveTime: resumeAt, epObj });
        }
      }, STARTUP_TIMEOUT_MS);

      const onMetaLoaded = () => {
        if (state.isDestroyed || myLoadSeq !== state.streamLoadSeq) return;
        clearStartupTimeout();
        ctx.controls?.hideLoading();
        video.playbackRate = state.currentPlaybackRate;
        ctx.controls?.updateMediaSessionMetadata();
        ctx.controls?.updateMediaSessionPosition(true);
        if (resumeAt > 0.5 && (!video.duration || resumeAt < video.duration - 1)) {
          if (!attached.handledStartPosition) {
            video.currentTime = resumeAt;
          }
          if (isAutoFailover) {
            showToast(`原线路异常，已自动切换至「${state.currentSourceName} · ${routeName}」（进度保留在 ${formatTime(resumeAt)}）`, {
              duration: 4600,
            });
          } else if (preserveTime !== null) {
            showToast(`已切换线路，进度保留在 ${formatTime(resumeAt)}`);
          } else {
            showToast(`已从 ${formatTime(resumeAt)} 继续播放`, {
              duration: 5000,
              actionLabel: '从头播放',
              onAction: () => {
                video.currentTime = 0;
                video.play().catch(() => {});
              },
            });
          }
        } else if (isAutoFailover) {
          showToast(`原线路异常，已自动切换至「${state.currentSourceName} · ${routeName}」`, { duration: 4200 });
        }
        ctx.controls?.updateTimeUI({ force: true });
        video.play().catch(() => {
          // Autoplay might be blocked without user gesture; controls stay visible
          stage.classList.remove('controls-hidden');
        });
      };

      video.addEventListener('loadedmetadata', onMetaLoaded, { once: true });

      // Update side panel & load danmaku asynchronously without blocking video startup
      ctx.sidePanel?.renderSidePanel();
      if (!isAutoFailover) {
        ctx.sidePanel?.loadDanmakuForCurrentEpisode();
      }
    } catch (err) {
      if (state.isDestroyed || myLoadSeq !== state.streamLoadSeq) return;
      await handleStreamFailure(err?.message || '流解析失败', { myLoadSeq, preserveTime: resumeAt, epObj });
    }
  }

  function getNextEpisodeObj() {
    const eps = state.currentRoutes[state.currentRouteIndex]?.episodes || [];
    const idx = eps.findIndex((e) => Number(e.number) === Number(state.currentEpisode?.number));
    return idx >= 0 && idx + 1 < eps.length ? eps[idx + 1] : null;
  }

  function maybePrewarmNextEpisode(cur, dur) {
    if (!state.currentSourceId || !dur || dur <= 15) return;
    if (cur / dur < 0.7 && dur - cur > 150) return;
    const nextEp = getNextEpisodeObj();
    if (!nextEp?.url) return;
    const key = `${state.currentSourceId}::${nextEp.url}`;
    if (state.prefetchedNextKey === key) return;
    state.prefetchedNextKey = key;
    api.prefetchEpisodeStream(state.currentSourceId, nextEp.url, { prewarmHls: true });
  }

  function playNextEpisode() {
    const eps = state.currentRoutes[state.currentRouteIndex]?.episodes || [];
    const idx = eps.findIndex((e) => Number(e.number) === Number(state.currentEpisode?.number));
    if (idx >= 0 && idx + 1 < eps.length) {
      loadEpisodeStream(eps[idx + 1]);
    } else {
      showToast('已经是最后一集了');
    }
  }

  function playPrevEpisode() {
    const eps = state.currentRoutes[state.currentRouteIndex]?.episodes || [];
    const idx = eps.findIndex((e) => Number(e.number) === Number(state.currentEpisode?.number));
    if (idx > 0) {
      loadEpisodeStream(eps[idx - 1]);
    } else {
      showToast('已经是第一集了');
    }
  }

  async function launchExternal(playerId) {
    if (!state.currentStream) {
      showToast('请等待视频流解析完成');
      return;
    }
    video.pause();
    await ctx.progressFav?.persistProgress(true);
    try {
      const res = await api.launchExternalPlayer({
        player: playerId,
        proxyUrl: state.currentStream.proxyUrl,
        rawUrl: state.currentStream.rawUrl,
        headers: state.currentStream.headers,
        title: `${animeTitle} - ${state.currentEpisode?.title || `EP ${state.currentEpisode?.number || 1}`}`,
        startSec: Math.floor(video.currentTime || 0),
        superResMode: settings.superResExternalSync !== false ? srConfig.mode : 'off',
        audioConfig: settings.audioExternalSync !== false ? { ...audioConfig } : false,
        subtitle: settings.subtitleExternalSync !== false ? ctx.subtitles?.getExternalSubtitlePayload() : null,
        tracking:
          !state.isLocalMode && animeId && state.currentEpisode
            ? {
                animeId,
                episodeNumber: Number(state.currentEpisode.number),
                episodeTitle: state.currentEpisode.title || '',
                animeTitle: anime.title || '',
                animeTitleCn: anime.titleCn || '',
                cover: anime.cover || '',
                sourceId: state.currentSourceId || '',
                sourceName: state.currentSourceName || '',
                routeName: state.currentRoutes[state.currentRouteIndex]?.name || '',
                streamUrl: state.currentEpisode.url || '',
                totalEpisodes: Number(anime.totalEpisodes || state.playerFavRecord?.total_eps || 0),
              }
            : null,
      });
      if (res.ok) {
        showToast(res.message);
      } else {
        showToast(`${res.message}（安装命令：${res.installHint}）`, {
          duration: 5500,
          actionLabel: '复制流地址',
          onAction: () => {
            navigator.clipboard?.writeText(res.playUrl || state.currentStream.proxyUrl).catch(() => {});
            showToast('已复制本地代理流地址');
          },
        });
      }
    } catch (err) {
      showToast(`调用外置播放器失败：${err.message}`);
    }
  }

  async function playLocalVideoFile(file, metaOverride = null) {
    if (!file) return;
    const myLoadSeq = ++state.streamLoadSeq;
    clearStartupTimeout();
    if (state.streamController) {
      state.streamController.destroy();
      state.streamController = null;
    }
    revokeLocalObjectUrl();
    localObjectUrl = URL.createObjectURL(file);

    const parsed = metaOverride || parseAnimeFilename(file.name);
    const epNum = Number(parsed.episodeNumber || 1);
    const displayTitle = parsed.title || file.name;
    const ext = (file.name.split('.').pop() || 'MP4').toUpperCase();

    state.isLocalMode = true;
    state.currentOfflineCache = null;
    state.currentEpisode = { number: epNum, title: `第 ${epNum} 话 · ${file.name}`, url: '' };
    state.currentStream = {
      type: 'mp4',
      proxyPath: localObjectUrl,
      proxyUrl: '',
      rawUrl: '',
      headers: {},
      isLocal: true,
    };
    syncOfflineButton();

    app.setTopbarTitle(`本地播放 · ${displayTitle}`);
    container.querySelector('#player-title-text').textContent = `${displayTitle} — 第 ${epNum} 话`;
    const metaEl = container.querySelector('#player-stream-meta');
    metaEl.innerHTML = `
      <span class="tag tag-ok">本地视频 · 零流量</span>
      <span class="tag tag-blue">${escapeHtml(ext)} · ${formatBytes(file.size)}</span>
      <span>${escapeHtml(file.name)}</span>
      <button type="button" class="tag tag-purple sr-status-pill ${srConfig.mode === 'off' ? 'hidden' : ''}" id="player-sr-pill">超分</button>
      <button type="button" class="tag tag-teal audio-status-pill ${ctx.mediaEffects?.isEnhancementRequested() ? '' : 'hidden'}" id="player-audio-pill">音质</button>
      <button type="button" class="tag tag-blue sub-status-pill hidden" id="player-subtitle-pill">字幕</button>
      <button type="button" class="tag dmk-status-pill" id="player-danmaku-pill">弹幕匹配中…</button>
    `;
    metaEl.querySelector('#player-danmaku-pill')?.addEventListener('click', () => ctx.sidePanel?.openDanmakuSideTab());
    metaEl.querySelector('#player-sr-pill')?.addEventListener('click', (e) => {
      e.stopPropagation();
      ctx.mediaEffects?.openSuperResPopover();
    });
    metaEl.querySelector('#player-audio-pill')?.addEventListener('click', (e) => {
      e.stopPropagation();
      ctx.mediaEffects?.openAudioPopover();
    });
    metaEl.querySelector('#player-subtitle-pill')?.addEventListener('click', (e) => {
      e.stopPropagation();
      ctx.subtitles?.openSubtitlePopover();
    });

    ctx.controls?.showLoading(`正在打开本地视频：${file.name}…`);
    video.src = localObjectUrl;
    video.load();
    ctx.mediaEffects?.setStreamEngine('native-direct');
    ctx.mediaEffects?.updateSuperResUI();
    ctx.mediaEffects?.updateAudioUI(ctx.mediaEffects?.audioEngine?.getDebugState());
    ctx.subtitles?.updateSubtitleUI();

    video.addEventListener(
      'loadedmetadata',
      () => {
        if (state.isDestroyed || myLoadSeq !== state.streamLoadSeq) return;
        ctx.controls?.hideLoading();
        video.playbackRate = state.currentPlaybackRate;
        ctx.controls?.updateTimeUI({ force: true });
        video.play().catch(() => {
          stage.classList.remove('controls-hidden');
        });
      },
      { once: true }
    );

    video.addEventListener(
      'error',
      () => {
        if (state.isDestroyed || myLoadSeq !== state.streamLoadSeq) return;
        ctx.controls?.hideLoading();
        showToast('浏览器解码此本地文件失败（MKV/HEVC 建议使用 IINA / mpv 或转封装 MP4）', { duration: 5500 });
      },
      { once: true }
    );

    ctx.sidePanel?.renderSidePanel();
    ctx.sidePanel?.loadDanmakuForCurrentEpisode({
      titleOverride: displayTitle,
      episodeOverride: epNum,
    });
  }

  function destroy() {
    clearStartupTimeout();
    clearOfflinePoll();
    revokeLocalObjectUrl();
    state.streamController?.destroy();
    state.streamController = null;
  }

  return {
    clearStartupTimeout,
    resetFailoverState,
    ensureRoutesForCandidate,
    findNextFailoverTarget,
    persistStickySourceBinding,
    handleStreamFailure,
    loadEpisodeStream,
    playLocalVideoFile,
    refreshOfflineMap,
    syncOfflineButton,
    getNextEpisodeObj,
    maybePrewarmNextEpisode,
    playNextEpisode,
    playPrevEpisode,
    launchExternal,
    destroy,
  };
}
