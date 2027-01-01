import { api, escapeHtml } from '../api.js';
import { showToast } from '../components/toast.js';
import { DanmakuEngine } from '../player/danmakuEngine.js';
import { bindPlayerControls } from './player/controlsBindings.js';
import { createMediaEffectsController } from './player/mediaEffectsController.js';
import {
  buildPlayerShellHtml,
  createInitialConfigs,
  resolveInitialPlaySession,
} from './player/playerTemplate.js';
import { createPopoverManager } from './player/popoverManager.js';
import { createProgressFavoritesController } from './player/progressFavorites.js';
import { createSidePanelController } from './player/sidePanelController.js';
import { createStreamFailoverController } from './player/streamFailoverController.js';
import { createSubtitleController } from './player/subtitleController.js';

export async function renderPlayerView(container, app, params = {}) {
  const animeId = String(params.id || '');
  if (!animeId) {
    app.navigate('schedule');
    return () => {};
  }

  container.innerHTML = `
    <div class="page-container">
      <div class="empty-state">
        <div class="spinner" style="margin:0 auto 12px"></div>
        <div>正在准备播放器与视频流代理…</div>
      </div>
    </div>
  `;

  // Fire settings, external players, favorites, and history immediately in parallel with session hydration
  const bootstrapMetaPromise = Promise.all([
    api.getSettings(),
    api.getExternalPlayers().catch(() => ({ players: { iina: { installed: false }, mpv: { installed: false } } })),
    api.getAnimeHistory(animeId).catch(() => ({ items: [] })),
    api.listFavorites('all').catch(() => ({ items: [] })),
  ]);

  let session;
  try {
    session = await resolveInitialPlaySession(app, params);
  } catch (err) {
    container.innerHTML = `
      <div class="page-container">
        <div class="empty-state">
          <div class="empty-state-title">播放器初始化失败</div>
          <div>${escapeHtml(err.message)}</div>
        </div>
      </div>
    `;
    return () => {};
  }

  const [{ settings }, extPlayersInfo, animeHistoryRes, allFavsRes] = await bootstrapMetaPromise;
  const playerFavRecord = (allFavsRes?.items || []).find((f) => String(f.anime_id) === animeId) || null;

  const progressMap = new Map();
  for (const h of animeHistoryRes.items || []) {
    progressMap.set(Number(h.episode_number), h);
  }

  const anime = session.anime;
  const animeTitle = anime.titleCn || anime.title || `番剧 #${animeId}`;
  app.setTopbarTitle(`${animeTitle} · 第 ${session.episode?.number || 1} 话`);

  const { dmkConfig, srConfig, audioConfig, subConfig, playbackPrefs } = createInitialConfigs(settings);

  const state = {
    playerFavRecord,
    hasAutoPromotedWatching: false,
    hasAutoMarkedCompleted: false,
    currentSourceId: session.sourceId,
    currentSourceName: session.sourceName,
    currentCandidateId: session.candidateId || '',
    currentCandidateTitle: session.candidateTitle || '',
    currentBinding: session.binding || null,
    currentRoutes: session.routes || [],
    currentRouteIndex: session.routeIndex || 0,
    currentEpisode: session.episode,
    currentStream: null,
    streamController: null,
    danmakuLoading: false,
    danmakuData: {
      comments: [],
      matched: false,
      mode: 'empty',
      animeTitle: '',
      episodeTitle: '',
      offsetSec: 0,
      diagnostics: [],
    },
    danmakuSearchHistory: playbackPrefs.danmakuSearchHistory,
    activeSideTab: 'episodes',
    lastRenderedSideTab: '',
    theaterMode: false,
    autoPlayNext: playbackPrefs.autoPlayNext,
    autoFailoverEnabled: playbackPrefs.autoFailoverEnabled,
    currentPlaybackRate: playbackPrefs.currentPlaybackRate,
    opSkippedThisEp: false,
    edAutoSkippedThisEp: false,
    isScrubbing: false,
    scrubRatio: 0,
    pendingSeekTarget: null,
    pendingSeekDelta: 0,
    lastSeekTapTs: 0,
    lastTimeLabel: '',
    streamLoadSeq: 0,
    prefetchedNextKey: '',
    lastSavedSec: -1,
    lastAttemptResumeAt: 0,
    isFailovering: false,
    failoverState: { epNum: null, triedKeys: new Set(), failedKeys: new Set(), attempts: 0, log: [] },
    routeDetailCache: new Map(),
    isDestroyed: false,
  };

  container.innerHTML = buildPlayerShellHtml({
    animeTitle,
    dmkConfig,
    srConfig,
    audioConfig,
    subConfig,
    currentPlaybackRate: state.currentPlaybackRate,
    initialVolume: playbackPrefs.initialVolume,
    initialMuted: playbackPrefs.initialMuted,
    skipOpSeconds: playbackPrefs.skipOpSeconds,
    extPlayersInfo,
    playerFavRecord: state.playerFavRecord,
  });

  const dom = {
    stage: container.querySelector('#video-stage'),
    video: container.querySelector('#animer-video'),
    srCanvas: container.querySelector('#superres-canvas'),
    srCompareOverlay: container.querySelector('#sr-compare-overlay'),
    srCompareDivider: container.querySelector('#sr-compare-divider'),
    subtitleOverlay: container.querySelector('#subtitle-overlay'),
    subtitleDropOverlay: container.querySelector('#subtitle-drop-overlay'),
    canvas: container.querySelector('#danmaku-canvas'),
    loadingOverlay: container.querySelector('#video-loading-overlay'),
    loadingText: container.querySelector('#video-loading-text'),
    osdEl: container.querySelector('#video-osd'),
    skipOpFloatingBtn: container.querySelector('#skip-op-floating-btn'),
    ctrlPip: container.querySelector('#ctrl-pip'),
    scrubberWrap: container.querySelector('#scrubber-wrap'),
    scrubberPlayed: container.querySelector('#scrubber-played'),
    scrubberBuffered: container.querySelector('#scrubber-buffered'),
    scrubberThumbPos: container.querySelector('#scrubber-thumb-pos'),
    scrubberTip: container.querySelector('#scrubber-hover-tip'),
    timeReadout: container.querySelector('#time-readout'),
    ctrlPlay: container.querySelector('#ctrl-play'),
    ctrlMute: container.querySelector('#ctrl-mute'),
    ctrlVolume: container.querySelector('#ctrl-volume'),
    ctrlSuperResBtn: container.querySelector('#ctrl-superres-btn'),
    ctrlSuperResLabel: container.querySelector('#ctrl-superres-label'),
    superResPopover: container.querySelector('#superres-popover'),
    srMetricsBadge: container.querySelector('#sr-metrics-badge'),
    srCompareToggle: container.querySelector('#sr-compare-toggle'),
    ctrlAudioBtn: container.querySelector('#ctrl-audio-btn'),
    audioPopover: container.querySelector('#audio-popover'),
    audioStatusBadge: container.querySelector('#audio-status-badge'),
    audioAbBtn: container.querySelector('#audio-ab-btn'),
    audioSpectrumCanvas: container.querySelector('#audio-spectrum-canvas'),
    ctrlSpeedBtn: container.querySelector('#ctrl-speed-btn'),
    speedPopover: container.querySelector('#speed-popover'),
    ctrlDmkToggle: container.querySelector('#ctrl-danmaku-toggle'),
    ctrlDmkSettings: container.querySelector('#ctrl-danmaku-settings'),
    dmkPopover: container.querySelector('#danmaku-popover'),
    ctrlSubBtn: container.querySelector('#ctrl-subtitle-btn'),
    subPopover: container.querySelector('#subtitle-popover'),
    subTrackList: container.querySelector('#sub-track-list'),
    subStatusBadge: container.querySelector('#sub-status-badge'),
    sideBody: container.querySelector('#side-panel-body'),
  };

  const danmakuEngine = new DanmakuEngine(dom.canvas, dom.video, dmkConfig);
  window.__ANIMER_DANMAKU_ENGINE__ = danmakuEngine;

  const ctx = {
    container,
    app,
    animeId,
    anime,
    animeTitle,
    session,
    settings,
    extPlayersInfo,
    progressMap,
    dmkConfig,
    srConfig,
    audioConfig,
    subConfig,
    playbackPrefs,
    danmakuEngine,
    dom,
    state,
    popovers: null,
    progressFav: null,
    mediaEffects: null,
    subtitles: null,
    sidePanel: null,
    streamFailover: null,
    controls: null,
  };

  ctx.popovers = createPopoverManager(dom.stage);
  ctx.progressFav = createProgressFavoritesController(ctx);
  ctx.mediaEffects = createMediaEffectsController(ctx);
  ctx.subtitles = createSubtitleController(ctx);
  ctx.sidePanel = createSidePanelController(ctx);
  ctx.streamFailover = createStreamFailoverController(ctx);
  ctx.controls = bindPlayerControls(ctx);

  const onPageHide = () => ctx.progressFav.persistProgressBeacon();
  window.addEventListener('pagehide', onPageHide);

  const saveTimer = setInterval(() => {
    if (!dom.video.paused) ctx.progressFav.persistProgress(false);
  }, 5000);

  // Kick off initial episode stream
  if (state.currentEpisode) {
    ctx.streamFailover.loadEpisodeStream(state.currentEpisode);
  } else {
    ctx.controls.hideLoading();
    ctx.sidePanel.renderSidePanel();
    showToast('当前未找到可播放剧集，请在右侧切换动漫源');
  }

  // Teardown returned to router when user navigates away
  return () => {
    state.isDestroyed = true;
    clearInterval(saveTimer);
    ctx.progressFav.persistProgressBeacon();
    window.removeEventListener('pagehide', onPageHide);
    ctx.controls.destroy();
    ctx.popovers.destroy();
    ctx.mediaEffects.destroy();
    ctx.subtitles.destroy();
    ctx.sidePanel.destroy();
    ctx.streamFailover.destroy();
    ctx.progressFav.destroy();
    danmakuEngine?.destroy();
    if (window.__ANIMER_DANMAKU_ENGINE__ === danmakuEngine) {
      delete window.__ANIMER_DANMAKU_ENGINE__;
    }
  };
}
