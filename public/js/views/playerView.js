import { api, escapeHtml, formatTime } from '../api.js';
import { icon } from '../components/icons.js';
import { openShortcutsModal } from '../components/modals.js';
import { applyStagger, initSlidingIndicator, replayAnimation } from '../components/motion.js';
import { showToast } from '../components/toast.js';
import { DanmakuEngine } from '../player/danmakuEngine.js';
import { attachMediaStream } from '../player/hlsEngine.js';
import { SUPER_RES_MODES, SUPER_RES_MODE_MAP, SuperResEngine } from '../player/superResEngine.js';
import { AUDIO_EQ_BANDS, AUDIO_PRESETS, AUDIO_PRESET_MAP, AudioEnhanceEngine } from '../player/audioEngine.js';

const SPEED_OPTIONS = [0.5, 0.75, 1.0, 1.25, 1.5, 1.75, 2.0];

function extractAliasesFromInfobox(infobox = []) {
  if (!Array.isArray(infobox)) return [];
  const out = [];
  const seen = new Set();
  for (const row of infobox) {
    const key = String(row?.key || '').trim();
    if (!/(别名|中文名|^alias$)/i.test(key)) continue;
    const parts = String(row?.value || '').split(/[\/、|,，\n]+/);
    for (const part of parts) {
      const clean = part.trim();
      if (clean.length < 2 || clean.length > 36) continue;
      const low = clean.toLowerCase();
      if (seen.has(low)) continue;
      seen.add(low);
      out.push(clean);
      if (out.length >= 6) return out;
    }
  }
  return out;
}

export async function renderPlayerView(container, app, params = {}) {
  const animeId = String(params.id || '');
  const initialEpNum = Number(params.ep || 1);
  const preferredSourceId = params.sourceId || '';
  const preferredRouteName = params.routeName || '';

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

  // Resolve full context (either carried from DetailView or hydrated cleanly on resume/deep-link)
  let session = app.state.activePlaySession;
  if (!session || String(session.anime?.id) !== animeId) {
    try {
      const preview = api.getSubjectPreview(animeId);
      const previewTitle = preview?.titleCn || preview?.title || '';
      const [anime, preMatchRes] = await Promise.all([
        api.getSubject(animeId),
        previewTitle
          ? api
              .smartMatchSources({
                animeId,
                titleCn: preview?.titleCn || '',
                title: preview?.title || '',
                airDate: preview?.airDate || '',
              })
              .catch(() => null)
          : Promise.resolve(null),
      ]);
      const displayTitle = anime.titleCn || anime.title || `番剧 #${animeId}`;
      const aliases = extractAliasesFromInfobox(anime.infobox);
      const matchRes =
        preMatchRes && displayTitle === previewTitle && (preMatchRes.recommended?.score || 0) >= 0.62
          ? preMatchRes
          : await api.smartMatchSources({
              animeId,
              titleCn: anime.titleCn || '',
              title: anime.title || '',
              aliases,
              airDate: anime.airDate || '',
            });
      const matches = matchRes.results || [];
      const rec = matchRes.recommended || null;
      const binding = matchRes.binding || null;

      let chosenSrc =
        (preferredSourceId && matches.find((m) => m.sourceId === preferredSourceId && m.items.length > 0)) ||
        (rec && matches.find((m) => m.sourceId === rec.sourceId && m.items.length > 0)) ||
        matches.find((m) => m.ok && m.items.length > 0) ||
        matches[0];

      let chosenCand = null;
      let routes = [];
      if (chosenSrc && chosenSrc.items.length > 0) {
        let candIdx = 0;
        if (rec && rec.sourceId === chosenSrc.sourceId && rec.candidateIndex < chosenSrc.items.length) {
          candIdx = rec.candidateIndex;
        }
        chosenCand = chosenSrc.items[candIdx] || chosenSrc.items[0];
        if (Array.isArray(chosenCand.routes) && chosenCand.routes.length > 0) {
          routes = chosenCand.routes;
        } else {
          const det = await api.getSourceDetail(chosenSrc.sourceId, chosenCand.id);
          routes = det.routes || [];
        }
      }

      let routeIdx = 0;
      const targetRouteName = preferredRouteName || rec?.routeName || binding?.route_name || '';
      if (targetRouteName && routes.length > 0) {
        const foundIdx = routes.findIndex((r) => r.name === targetRouteName);
        if (foundIdx >= 0) routeIdx = foundIdx;
      }

      const eps = routes[routeIdx]?.episodes || [];
      const chosenEp = eps.find((e) => Number(e.number) === initialEpNum) || eps[0] || null;

      session = {
        anime,
        sourceId: chosenSrc?.sourceId || '',
        sourceName: chosenSrc?.sourceName || '',
        candidateId: chosenCand?.id ? String(chosenCand.id) : '',
        candidateTitle: chosenCand?.title || '',
        binding,
        routes,
        routeIndex: routeIdx,
        episode: chosenEp,
        allSourceMatches: matches,
      };
      app.state.activePlaySession = session;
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
  }

  const [{ settings }, extPlayersInfo, animeHistoryRes, allFavsRes] = await bootstrapMetaPromise;
  let playerFavRecord = (allFavsRes?.items || []).find((f) => String(f.anime_id) === animeId) || null;
  const FAV_STATUS_LABEL = { watching: '在看', plan: '想看', completed: '看过', dropped: '搁置' };

  const progressMap = new Map();
  for (const h of animeHistoryRes.items || []) {
    progressMap.set(Number(h.episode_number), h);
  }

  const anime = session.anime;
  const animeTitle = anime.titleCn || anime.title || `番剧 #${animeId}`;
  app.setTopbarTitle(`${animeTitle} · 第 ${session.episode?.number || 1} 话`);

  // Mutable playback state
  let currentSourceId = session.sourceId;
  let currentSourceName = session.sourceName;
  let currentCandidateId = session.candidateId || '';
  let currentCandidateTitle = session.candidateTitle || '';
  let currentBinding = session.binding || null;
  let currentRoutes = session.routes || [];
  let currentRouteIndex = session.routeIndex || 0;
  let currentEpisode = session.episode;
  let currentStream = null;
  let streamController = null;
  let danmakuEngine = null;
  let superResEngine = null;
  let audioEngine = null;
  let danmakuLoading = false;
  let danmakuData = { comments: [], matched: false, mode: 'empty', animeTitle: '', episodeTitle: '', offsetSec: 0, diagnostics: [] };
  let activeSideTab = 'episodes';
  let theaterMode = false;
  let autoPlayNext = settings.autoPlayNext !== false;
  let autoFailoverEnabled = settings.autoSourceFailover !== false;
  const autoTrackFavorites = settings.autoTrackFavorites !== false;
  let hasAutoPromotedWatching = false;
  let hasAutoMarkedCompleted = false;
  const MAX_AUTO_FAILOVER_HOPS = 4;
  const STARTUP_TIMEOUT_MS = 12000;
  let skipOpSeconds = Number(settings.skipOpSeconds || 85);
  const showSkipOpPill = settings.showSkipOpPill !== false;
  const autoSkipEdSeconds = Math.max(0, Math.min(240, Number(settings.autoSkipEdSeconds || 0)));
  let currentPlaybackRate = Math.max(0.5, Math.min(2.0, Number(settings.playerPlaybackRate ?? 1.0) || 1.0));
  const initialVolume = Math.max(0, Math.min(1, Number(settings.playerVolume ?? 0.9)));
  const initialMuted = Boolean(settings.playerMuted);
  let opSkippedThisEp = false;
  let edAutoSkippedThisEp = false;
  let edSkipCountdownTimer = null;
  let volumePersistTimer = null;
  let lastMediaSessionPosTs = 0;
  let hideControlsTimer = null;
  let osdTimer = null;
  let waitingOverlayTimer = null;
  let startupTimeoutTimer = null;
  let seekCommitTimer = null;
  let seekPersistTimer = null;
  let hoverPrefetchTimer = null;
  let pendingSeekTarget = null;
  let pendingSeekDelta = 0;
  let lastSeekTapTs = 0;
  let isScrubbing = false;
  let scrubRatio = 0;
  let lastTimeLabel = '';
  let streamLoadSeq = 0;
  let prefetchedNextKey = '';
  let lastSavedSec = -1;
  let lastAttemptResumeAt = 0;
  let isFailovering = false;
  let failoverState = { epNum: null, triedKeys: new Set(), failedKeys: new Set(), attempts: 0, log: [] };
  let routeDetailCache = new Map();
  let saveTimer = null;
  let isDestroyed = false;

  let danmakuSearchHistory = Array.isArray(settings.danmakuSearchHistory) ? [...settings.danmakuSearchHistory] : [];

  const dmkConfig = {
    enabled: settings.danmakuEnabled !== false,
    opacity: Number(settings.danmakuOpacity ?? 0.85),
    fontSize: Number(settings.danmakuFontSize ?? 22),
    fontWeight: Number(settings.danmakuFontWeight ?? 600),
    strokeWidth: Number(settings.danmakuStrokeWidth ?? 1.5),
    lineHeight: Number(settings.danmakuLineHeight ?? 1.4),
    duration: Number(settings.danmakuDuration ?? 8.0),
    staticDuration: Number(settings.danmakuStaticDuration ?? 4.0),
    area: Number(settings.danmakuArea ?? 0.75),
    safeArea: settings.danmakuSafeArea !== false,
    massiveMode: Boolean(settings.danmakuMassiveMode),
    hideScroll: Boolean(settings.danmakuHideScroll),
    hideTop: Boolean(settings.danmakuHideTop),
    hideBottom: Boolean(settings.danmakuHideBottom),
    disableColor: Boolean(settings.danmakuDisableColor),
    followSpeed: settings.danmakuFollowSpeed !== false,
    autoScaleFont: Boolean(settings.danmakuAutoScaleFont),
    merge: settings.danmakuMerge !== false,
    mergeWindowSec: Number(settings.danmakuMergeWindowSec ?? 15),
    sourceBilibili: settings.danmakuSourceBilibili !== false,
    sourceAnimeko: settings.danmakuSourceAnimeko !== false,
    sourceTencent: settings.danmakuSourceTencent !== false,
    sourceIqiyi: settings.danmakuSourceIqiyi !== false,
    sourceGamer: settings.danmakuSourceGamer !== false,
    sourceDandan: settings.danmakuSourceDandan !== false,
    sourceOther: settings.danmakuSourceOther !== false,
    shieldRules: Array.isArray(settings.danmakuShieldRules) ? [...settings.danmakuShieldRules] : [],
    offsetSec: 0,
  };

  const srConfig = {
    mode: SUPER_RES_MODE_MAP[settings.superResMode] ? settings.superResMode : 'off',
    strength: Number(settings.superResStrength ?? 0.65),
    denoise: Number(settings.superResDenoise ?? 0.35),
    vivid: Boolean(settings.superResVivid),
  };
  let srCompareEnabled = false;
  let srCompareRatio = 0.5;
  let srMetricsState = null;

  const initialAudioMode = AUDIO_PRESET_MAP[settings.audioMode] ? settings.audioMode : 'anime';
  const initialAudioPreset = AUDIO_PRESET_MAP[initialAudioMode];
  const audioConfig = {
    mode: initialAudioMode,
    boost: Math.max(1.0, Math.min(2.0, Number(settings.audioBoost ?? 1.0) || 1.0)),
    loudnessNorm:
      settings.audioLoudnessNorm !== undefined ? Boolean(settings.audioLoudnessNorm) : Boolean(initialAudioPreset.loudnessNorm),
    clarity: Math.max(0, Math.min(1, Number(settings.audioClarity ?? initialAudioPreset.clarity))),
    spatial: Math.max(0, Math.min(1, Number(settings.audioSpatial ?? initialAudioPreset.spatial))),
    eqGains:
      Array.isArray(settings.audioEqGains) && settings.audioEqGains.length === 5
        ? settings.audioEqGains.map((v) => Number(Math.max(-6, Math.min(6, Number(v) || 0)).toFixed(1)))
        : [...initialAudioPreset.eq],
    eqCustomized: Boolean(settings.audioEqCustomized),
  };
  let audioStatusState = null;
  let activeAudioTab = 'presets';
  let audioSpectrumRaf = null;
  let audioSpectrumLastTs = 0;

  container.innerHTML = `
    <div class="player-layout" id="player-layout">
      <div class="player-primary">
        <!-- Video Cinema Stage -->
        <div class="video-stage" id="video-stage">
          <video id="animer-video" playsinline preload="auto" crossorigin="anonymous"></video>
          <canvas id="superres-canvas" class="superres-canvas hidden" data-sr-mode="${escapeHtml(srConfig.mode)}" data-sr-status="off"></canvas>
          <canvas id="danmaku-canvas" class="danmaku-canvas"></canvas>

          <div class="sr-compare-overlay hidden" id="sr-compare-overlay">
            <div class="sr-compare-divider" id="sr-compare-divider" title="左右拖动对比原画与超分效果">
              <div class="sr-compare-handle">原画 ◂▸ 超分</div>
            </div>
          </div>

          <div class="video-overlay-status" id="video-loading-overlay">
            <div class="spinner"></div>
            <div id="video-loading-text">正在解析视频流并建立本地代理…</div>
          </div>

          <div class="video-osd" id="video-osd"></div>

          <button type="button" class="skip-op-pill hidden" id="skip-op-floating-btn" title="跳过片头 (S)">
            <span>跳过片头</span>
            <span class="tabular">+${skipOpSeconds}s</span>
          </button>

          <!-- Custom macOS Frosted Controls -->
          <div class="player-controls" id="player-controls">
            <div class="scrubber-wrap" id="scrubber-wrap">
              <div class="scrubber-hover-tip" id="scrubber-hover-tip">00:00</div>
              <div class="scrubber-track">
                <div class="scrubber-rail">
                  <div class="scrubber-buffered" id="scrubber-buffered"></div>
                  <div class="scrubber-played" id="scrubber-played"></div>
                </div>
                <div class="scrubber-thumb-pos" id="scrubber-thumb-pos">
                  <div class="scrubber-thumb" id="scrubber-thumb"></div>
                </div>
              </div>
            </div>

            <div class="controls-row">
              <div class="controls-left">
                <button class="ctrl-btn" id="ctrl-play" title="播放 / 暂停 (Space)">${icon('play')}</button>
                <button class="ctrl-btn" id="ctrl-next" title="下一集 (N)">${icon('next')}</button>
                <span class="time-readout" id="time-readout">00:00 / 00:00</span>

                <div class="volume-group">
                  <button class="ctrl-btn" id="ctrl-mute" title="静音 (M)">${initialMuted || initialVolume === 0 ? icon('mute') : icon('volume')}</button>
                  <input type="range" id="ctrl-volume" class="range-slider volume-slider" min="0" max="1" step="0.02" value="${initialVolume}" aria-label="音量" />
                </div>
              </div>

              <div class="controls-right">
                <button class="ctrl-btn ${dmkConfig.enabled ? 'active' : ''}" id="ctrl-danmaku-toggle" title="开关弹幕 (D)">
                  ${icon('danmaku')} <span>弹</span>
                </button>

                <div class="popover-anchor">
                  <button class="ctrl-btn" id="ctrl-danmaku-settings" title="Kazumi 风格弹幕设置">${icon('sliders')}</button>
                  <div class="player-popover dmk-popover-rich hidden" id="danmaku-popover">
                    <div class="dmk-popover-tabs" id="dmk-popover-tabs">
                      <button type="button" class="dmk-popover-tab active" data-dmk-pop-tab="appearance">外观与速度</button>
                      <button type="button" class="dmk-popover-tab" data-dmk-pop-tab="filter">过滤与来源</button>
                    </div>

                    <div id="dmk-pop-pane-appearance">
                      <div class="dmk-setting-row">
                        <div class="dmk-setting-label"><span>不透明度</span><span class="tabular" id="dmk-val-opacity">${Math.round(dmkConfig.opacity * 100)}%</span></div>
                        <input type="range" id="dmk-opacity" class="range-slider" min="0.2" max="1" step="0.05" value="${dmkConfig.opacity}" />
                      </div>
                      <div class="dmk-setting-row">
                        <div class="dmk-setting-label"><span>字号大小</span><span class="tabular" id="dmk-val-size">${dmkConfig.fontSize}px</span></div>
                        <input type="range" id="dmk-size" class="range-slider" min="14" max="36" step="1" value="${dmkConfig.fontSize}" />
                      </div>
                      <div class="dmk-setting-row">
                        <div class="dmk-setting-label"><span>字体粗细</span><span class="tabular" id="dmk-val-weight">${dmkConfig.fontWeight}</span></div>
                        <input type="range" id="dmk-weight" class="range-slider" min="300" max="800" step="100" value="${dmkConfig.fontWeight}" />
                      </div>
                      <div class="dmk-setting-row">
                        <div class="dmk-setting-label"><span>描边粗细</span><span class="tabular" id="dmk-val-stroke">${dmkConfig.strokeWidth.toFixed(1)}px</span></div>
                        <input type="range" id="dmk-stroke" class="range-slider" min="0" max="3" step="0.5" value="${dmkConfig.strokeWidth}" />
                      </div>
                      <div class="dmk-setting-row">
                        <div class="dmk-setting-label"><span>行高间距</span><span class="tabular" id="dmk-val-lineheight">${dmkConfig.lineHeight.toFixed(1)}×</span></div>
                        <input type="range" id="dmk-lineheight" class="range-slider" min="1.0" max="2.0" step="0.1" value="${dmkConfig.lineHeight}" />
                      </div>
                      <div class="dmk-setting-row">
                        <div class="dmk-setting-label"><span>滚动持续时间</span><span class="tabular" id="dmk-val-duration">${dmkConfig.duration.toFixed(0)}s</span></div>
                        <input type="range" id="dmk-duration" class="range-slider" min="3" max="16" step="1" value="${dmkConfig.duration}" />
                      </div>
                      <div class="dmk-setting-row">
                        <div class="dmk-setting-label"><span>显示区域</span><span class="tabular" id="dmk-val-area">${Math.round(dmkConfig.area * 100)}%</span></div>
                        <input type="range" id="dmk-area" class="range-slider" min="0.25" max="1" step="0.25" value="${dmkConfig.area}" />
                      </div>
                      <div class="dmk-check-grid">
                        <label class="dmk-check-item"><input type="checkbox" id="dmk-safe-area" ${dmkConfig.safeArea ? 'checked' : ''} /> 防挡字幕</label>
                        <label class="dmk-check-item"><input type="checkbox" id="dmk-massive-mode" ${dmkConfig.massiveMode ? 'checked' : ''} /> 海量弹幕</label>
                        <label class="dmk-check-item"><input type="checkbox" id="dmk-follow-speed" ${dmkConfig.followSpeed ? 'checked' : ''} /> 跟随倍速</label>
                        <label class="dmk-check-item"><input type="checkbox" id="dmk-disable-color" ${dmkConfig.disableColor ? 'checked' : ''} /> 纯白模式</label>
                        <label class="dmk-check-item"><input type="checkbox" id="dmk-auto-scale" ${dmkConfig.autoScaleFont ? 'checked' : ''} /> 字号自适应</label>
                      </div>
                    </div>

                    <div id="dmk-pop-pane-filter" class="hidden">
                      <div style="font-size:11.5px;color:var(--text-tertiary);margin-bottom:6px">类型与合并</div>
                      <div class="dmk-check-grid" style="margin-top:0;margin-bottom:12px">
                        <label class="dmk-check-item"><input type="checkbox" id="dmk-merge" ${dmkConfig.merge ? 'checked' : ''} /> 合并重复 (×N)</label>
                        <label class="dmk-check-item"><input type="checkbox" id="dmk-hide-scroll" ${dmkConfig.hideScroll ? 'checked' : ''} /> 屏蔽滚动</label>
                        <label class="dmk-check-item"><input type="checkbox" id="dmk-hide-top" ${dmkConfig.hideTop ? 'checked' : ''} /> 屏蔽顶部</label>
                        <label class="dmk-check-item"><input type="checkbox" id="dmk-hide-bottom" ${dmkConfig.hideBottom ? 'checked' : ''} /> 屏蔽底部</label>
                      </div>

                      <div style="font-size:11.5px;color:var(--text-tertiary);margin-bottom:6px">聚合来源过滤（实时生效）</div>
                      <div class="dmk-chip-row" style="margin-bottom:12px">
                        <button type="button" class="dmk-chip ${dmkConfig.sourceBilibili ? 'active' : ''}" data-dmk-src="sourceBilibili">BiliBili</button>
                        <button type="button" class="dmk-chip ${dmkConfig.sourceAnimeko ? 'active' : ''}" data-dmk-src="sourceAnimeko">Animeko</button>
                        <button type="button" class="dmk-chip ${dmkConfig.sourceTencent ? 'active' : ''}" data-dmk-src="sourceTencent">腾讯</button>
                        <button type="button" class="dmk-chip ${dmkConfig.sourceIqiyi ? 'active' : ''}" data-dmk-src="sourceIqiyi">爱奇艺</button>
                        <button type="button" class="dmk-chip ${dmkConfig.sourceGamer ? 'active' : ''}" data-dmk-src="sourceGamer">巴哈</button>
                        <button type="button" class="dmk-chip ${dmkConfig.sourceDandan ? 'active' : ''}" data-dmk-src="sourceDandan">弹弹play</button>
                        <button type="button" class="dmk-chip ${dmkConfig.sourceOther ? 'active' : ''}" data-dmk-src="sourceOther">其他</button>
                      </div>

                      <button type="button" class="btn btn-sm" id="dmk-open-shield-panel" style="width:100%">
                        管理关键词 / 正则屏蔽词 (${dmkConfig.shieldRules.length}) →
                      </button>
                    </div>
                  </div>
                </div>

                <div class="popover-anchor">
                  <button class="ctrl-btn ${srConfig.mode !== 'off' ? 'active' : ''}" id="ctrl-superres-btn" title="GPU 实时超分辨率 (U)">
                    ${icon('sparkles')} <span id="ctrl-superres-label">${escapeHtml(SUPER_RES_MODE_MAP[srConfig.mode]?.shortLabel || '超分')}</span>
                  </button>
                  <div class="player-popover sr-popover hidden" id="superres-popover">
                    <div class="sr-popover-header">
                      <span class="sr-popover-title">GPU 实时超分辨率</span>
                      <span class="sr-metrics-bar ${srConfig.mode !== 'off' ? 'active' : ''}" id="sr-metrics-badge">${srConfig.mode === 'off' ? '原画直出' : '初始化中…'}</span>
                    </div>

                    <div class="sr-mode-list" id="sr-mode-list">
                      ${SUPER_RES_MODES.map(
                        (m) => `
                        <button type="button" class="sr-mode-item ${m.id === srConfig.mode ? 'active' : ''}" data-sr-mode="${m.id}">
                          <span class="sr-mode-name">${escapeHtml(m.label)}</span>
                          <span class="sr-mode-desc">${escapeHtml(m.desc)}</span>
                        </button>`
                      ).join('')}
                    </div>

                    <div class="sr-divider-hr"></div>

                    <div class="dmk-setting-row">
                      <div class="dmk-setting-label"><span>锐化与线条强度</span><span class="tabular" id="sr-val-strength">${Math.round(srConfig.strength * 100)}%</span></div>
                      <input type="range" id="sr-strength" class="range-slider" min="0" max="1" step="0.05" value="${srConfig.strength}" />
                    </div>
                    <div class="dmk-setting-row">
                      <div class="dmk-setting-label"><span>动漫降噪（Anime4K）</span><span class="tabular" id="sr-val-denoise">${Math.round(srConfig.denoise * 100)}%</span></div>
                      <input type="range" id="sr-denoise" class="range-slider" min="0" max="1" step="0.05" value="${srConfig.denoise}" />
                    </div>

                    <div class="dmk-check-grid" style="margin-top:10px">
                      <label class="dmk-check-item"><input type="checkbox" id="sr-compare-toggle" /> 分屏对比</label>
                      <label class="dmk-check-item"><input type="checkbox" id="sr-vivid-toggle" ${srConfig.vivid ? 'checked' : ''} /> 色彩通透</label>
                    </div>
                  </div>
                </div>

                <div class="popover-anchor">
                  <button class="ctrl-btn ${audioConfig.mode !== 'off' ? 'active' : ''}" id="ctrl-audio-btn" title="实时音质增强 / 均衡器 (A)" aria-label="音质增强">
                    ${icon('audio')}
                  </button>
                  <div class="player-popover audio-popover hidden" id="audio-popover">
                    <div class="sr-popover-header">
                      <span class="sr-popover-title">实时音质增强</span>
                      <div style="display:flex;align-items:center;gap:5px">
                        <span class="sr-metrics-bar ${audioConfig.mode !== 'off' ? 'active' : ''}" id="audio-status-badge">${audioConfig.mode === 'off' ? '原声直出' : escapeHtml(AUDIO_PRESET_MAP[audioConfig.mode]?.label || '增强')}</span>
                        <button type="button" class="audio-ab-btn" id="audio-ab-btn" title="瞬间切换原声对比增强效果">A/B 原声</button>
                      </div>
                    </div>

                    <div class="dmk-popover-tabs" id="audio-popover-tabs">
                      <button type="button" class="dmk-popover-tab active" data-audio-pop-tab="presets">预设与增强</button>
                      <button type="button" class="dmk-popover-tab" data-audio-pop-tab="eq">5段均衡器</button>
                    </div>

                    <div id="audio-pop-pane-presets">
                      <div class="audio-preset-grid" id="audio-mode-list">
                        ${AUDIO_PRESETS.map(
                          (p) => `
                          <button type="button" class="sr-mode-item audio-preset-btn ${p.id === audioConfig.mode ? 'active' : ''}" data-audio-mode="${p.id}" title="${escapeHtml(p.desc)}">
                            <span class="sr-mode-name">${escapeHtml(p.label)}</span>
                            <span class="sr-mode-desc">${escapeHtml(p.id === 'off' ? '无处理直出' : p.id === 'anime' ? '去闷糊·声优清晰' : p.id === 'vocal' ? '对白突出·低杂音' : p.id === 'cinema' ? '低频饱满·宽声场' : '防爆音·夜听护耳')}</span>
                          </button>`
                        ).join('')}
                      </div>

                      <div class="sr-divider-hr"></div>

                      <label class="dmk-check-item" style="margin-bottom:6px">
                        <input type="checkbox" id="audio-norm-toggle" ${audioConfig.loudnessNorm ? 'checked' : ''} />
                        <span>智能响度平衡（防爆音 / 提对白）</span>
                      </label>

                      <div class="dmk-setting-row">
                        <div class="dmk-setting-label"><span>音量增益（防片源过小）</span><span class="tabular" id="audio-val-boost">${Math.round(audioConfig.boost * 100)}%</span></div>
                        <input type="range" id="audio-boost" class="range-slider" min="1" max="2" step="0.05" value="${audioConfig.boost}" />
                      </div>
                      <div class="dmk-setting-row">
                        <div class="dmk-setting-label"><span>高频清晰度（低码率修复）</span><span class="tabular" id="audio-val-clarity">${Math.round(audioConfig.clarity * 100)}%</span></div>
                        <input type="range" id="audio-clarity" class="range-slider" min="0" max="1" step="0.05" value="${audioConfig.clarity}" />
                      </div>
                      <div class="dmk-setting-row" style="margin-bottom:0">
                        <div class="dmk-setting-label"><span>声场拓宽（Mid-Side 立体声）</span><span class="tabular" id="audio-val-spatial">${Math.round(audioConfig.spatial * 100)}%</span></div>
                        <input type="range" id="audio-spatial" class="range-slider" min="0" max="1" step="0.05" value="${audioConfig.spatial}" />
                      </div>
                    </div>

                    <div id="audio-pop-pane-eq" class="hidden">
                      <div class="audio-spectrum-wrap">
                        <canvas id="audio-spectrum-canvas" width="260" height="36"></canvas>
                      </div>
                      <div class="audio-eq-list">
                        ${AUDIO_EQ_BANDS.map(
                          (b, idx) => `
                          <div class="audio-eq-row">
                            <div class="dmk-setting-label">
                              <span>${escapeHtml(b.label)} <span style="color:var(--text-tertiary)">· ${escapeHtml(b.role)}</span></span>
                              <span class="tabular" id="audio-eq-val-${idx}">${audioConfig.eqGains[idx] >= 0 ? '+' : ''}${audioConfig.eqGains[idx].toFixed(1)} dB</span>
                            </div>
                            <input type="range" class="range-slider" data-audio-eq-idx="${idx}" min="-6" max="6" step="0.1" value="${audioConfig.eqGains[idx]}" />
                          </div>`
                        ).join('')}
                      </div>
                      <div class="audio-eq-footer">
                        <span class="tag ${audioConfig.eqCustomized ? 'tag-gold' : ''}" id="audio-eq-custom-tag" style="font-size:10.5px">${audioConfig.eqCustomized ? '已微调曲线' : '预设曲线'}</span>
                        <button type="button" class="btn btn-ghost btn-sm" id="audio-eq-reset-btn" style="height:24px;padding:0 8px;font-size:11.5px">恢复预设曲线</button>
                      </div>
                    </div>
                  </div>
                </div>

                <div class="popover-anchor">
                  <button class="ctrl-btn tabular" id="ctrl-speed-btn" title="播放倍速 ([ / ])">${currentPlaybackRate.toFixed(currentPlaybackRate % 1 === 0 ? 1 : 2)}×</button>
                  <div class="player-popover speed-popover hidden" id="speed-popover">
                    ${SPEED_OPTIONS.map(
                      (sp) =>
                        `<button class="speed-option ${Math.abs(sp - currentPlaybackRate) < 0.01 ? 'active' : ''}" data-speed="${sp}">${sp.toFixed(sp % 1 === 0 ? 1 : 2)}×</button>`
                    ).join('')}
                  </div>
                </div>

                <button class="ctrl-btn" id="ctrl-skip-op" title="跳过片头 +${skipOpSeconds}s (S)">+OP</button>
                <button class="ctrl-btn" id="ctrl-pip" title="画中画 (I)">${icon('pip')}</button>
                <button class="ctrl-btn" id="ctrl-theater" title="宽屏模式 (W)">${icon('theater')}</button>
                <button class="ctrl-btn" id="ctrl-fullscreen" title="全屏 (F)">${icon('fullscreen')}</button>
              </div>
            </div>
          </div>
        </div>

        <!-- Stream Metadata & External Player Action Bar -->
        <div class="player-meta-bar">
          <div class="player-title-wrap">
            <div class="player-anime-title" id="player-title-text">${escapeHtml(animeTitle)}</div>
            <div class="player-stream-meta" id="player-stream-meta">
              <span class="tag tag-blue">本地代理</span>
              <span>准备中…</span>
            </div>
          </div>

          <div class="player-ext-actions">
            <button class="btn btn-sm" id="launch-iina-btn" title="${extPlayersInfo.players?.iina?.installed ? '调用本机 IINA 播放当前剧集' : '未检测到 IINA（点击查看安装命令）'}">
              <span class="status-dot ${extPlayersInfo.players?.iina?.installed ? 'ok' : ''}"></span>
              IINA 播放
            </button>
            <button class="btn btn-sm" id="launch-mpv-btn" title="${extPlayersInfo.players?.mpv?.installed ? '调用本机 mpv 播放当前剧集' : '未检测到 mpv（点击查看安装命令）'}">
              <span class="status-dot ${extPlayersInfo.players?.mpv?.installed ? 'ok' : ''}"></span>
              mpv 播放
            </button>
            <button class="btn btn-sm" id="copy-proxy-url-btn" title="复制本地代理流地址">复制流地址</button>
            <button class="btn btn-sm ${playerFavRecord ? 'is-fav-active' : ''}" id="player-fav-btn" title="一键加入或移出追番列表">
              ${playerFavRecord ? `★ ${FAV_STATUS_LABEL[playerFavRecord.status] || '已追番'}` : '+ 追番'}
            </button>
            <button class="btn btn-ghost btn-sm" id="player-back-detail-btn">返回详情</button>
          </div>
        </div>
      </div>

      <!-- Right Collapsible Side Panel (Episodes / Sources & Routes / Danmaku) -->
      <aside class="player-side-panel">
        <div class="side-tabs" id="player-side-tabs">
          <button class="side-tab-btn active" data-side="episodes">选集</button>
          <button class="side-tab-btn" data-side="sources">换源</button>
          <button class="side-tab-btn" data-side="danmaku" id="side-tab-danmaku">弹幕</button>
        </div>
        <div class="side-panel-body" id="side-panel-body"></div>
      </aside>
    </div>
  `;

  const stage = container.querySelector('#video-stage');
  const video = container.querySelector('#animer-video');
  const srCanvas = container.querySelector('#superres-canvas');
  const srCompareOverlay = container.querySelector('#sr-compare-overlay');
  const srCompareDivider = container.querySelector('#sr-compare-divider');
  const canvas = container.querySelector('#danmaku-canvas');
  const loadingOverlay = container.querySelector('#video-loading-overlay');
  const loadingText = container.querySelector('#video-loading-text');
  const osdEl = container.querySelector('#video-osd');
  const skipOpFloatingBtn = container.querySelector('#skip-op-floating-btn');
  const ctrlPip = container.querySelector('#ctrl-pip');
  const scrubberWrap = container.querySelector('#scrubber-wrap');
  const scrubberPlayed = container.querySelector('#scrubber-played');
  const scrubberBuffered = container.querySelector('#scrubber-buffered');
  const scrubberThumbPos = container.querySelector('#scrubber-thumb-pos');
  const scrubberTip = container.querySelector('#scrubber-hover-tip');
  const timeReadout = container.querySelector('#time-readout');
  const ctrlPlay = container.querySelector('#ctrl-play');
  const ctrlMute = container.querySelector('#ctrl-mute');
  const ctrlVolume = container.querySelector('#ctrl-volume');
  const ctrlSuperResBtn = container.querySelector('#ctrl-superres-btn');
  const ctrlSuperResLabel = container.querySelector('#ctrl-superres-label');
  const superResPopover = container.querySelector('#superres-popover');
  const srMetricsBadge = container.querySelector('#sr-metrics-badge');
  const srCompareToggle = container.querySelector('#sr-compare-toggle');
  const ctrlAudioBtn = container.querySelector('#ctrl-audio-btn');
  const audioPopover = container.querySelector('#audio-popover');
  const audioStatusBadge = container.querySelector('#audio-status-badge');
  const audioAbBtn = container.querySelector('#audio-ab-btn');
  const audioSpectrumCanvas = container.querySelector('#audio-spectrum-canvas');
  const ctrlSpeedBtn = container.querySelector('#ctrl-speed-btn');
  const speedPopover = container.querySelector('#speed-popover');
  const ctrlDmkToggle = container.querySelector('#ctrl-danmaku-toggle');
  const ctrlDmkSettings = container.querySelector('#ctrl-danmaku-settings');
  const dmkPopover = container.querySelector('#danmaku-popover');
  const sideBody = container.querySelector('#side-panel-body');
  const sideTabsIndicator = initSlidingIndicator(container.querySelector('#player-side-tabs'), {
    itemSelector: '.side-tab-btn',
  });
  const dmkPopoverTabsIndicator = initSlidingIndicator(container.querySelector('#dmk-popover-tabs'), {
    itemSelector: '.dmk-popover-tab',
  });
  const audioTabsIndicator = initSlidingIndicator(container.querySelector('#audio-popover-tabs'), {
    itemSelector: '.dmk-popover-tab',
  });
  let lastRenderedSideTab = '';

  danmakuEngine = new DanmakuEngine(canvas, video, dmkConfig);
  window.__ANIMER_DANMAKU_ENGINE__ = danmakuEngine;

  function syncCompareOverlayGeometry() {
    if (!srCompareEnabled || srConfig.mode === 'off' || !superResEngine) {
      srCompareOverlay.classList.add('hidden');
      return;
    }
    const rect = superResEngine.getVideoRectInStage();
    srCompareOverlay.style.left = `${rect.left}px`;
    srCompareOverlay.style.top = `${rect.top}px`;
    srCompareOverlay.style.width = `${rect.width}px`;
    srCompareOverlay.style.height = `${rect.height}px`;
    srCompareDivider.style.left = `${srCompareRatio * 100}%`;
    srCompareOverlay.classList.remove('hidden');
  }

  function updateSuperResUI(metrics = srMetricsState) {
    const modeInfo = SUPER_RES_MODE_MAP[srConfig.mode] || SUPER_RES_MODES[0];
    const isOn = srConfig.mode !== 'off';
    ctrlSuperResBtn.classList.toggle('active', isOn);
    ctrlSuperResLabel.textContent = modeInfo.shortLabel;
    superResPopover.querySelectorAll('[data-sr-mode]').forEach((btn) => {
      btn.classList.toggle('active', btn.getAttribute('data-sr-mode') === srConfig.mode);
    });

    if (srMetricsBadge) {
      srMetricsBadge.classList.toggle('active', isOn);
      if (!isOn) {
        srMetricsBadge.textContent = '原画直出';
      } else if (metrics?.unsupported) {
        srMetricsBadge.textContent = 'WebGL 不可用';
      } else if (metrics?.inputHeight > 0 && metrics?.outputHeight > 0) {
        const backendTag = metrics.backend === 'webgl2' ? 'WebGL2' : metrics.backend === 'webgl1' ? 'WebGL' : 'GPU';
        srMetricsBadge.textContent = `${metrics.inputHeight}p → ${metrics.outputHeight}p · ${backendTag}`;
      } else {
        srMetricsBadge.textContent = `${modeInfo.label} · 就绪`;
      }
    }

    const srPill = container.querySelector('#player-sr-pill');
    if (srPill) {
      if (isOn) {
        srPill.classList.remove('hidden');
        const resPart =
          metrics?.inputHeight > 0 && metrics?.outputHeight > 0
            ? ` (${metrics.inputHeight}p→${metrics.outputHeight}p)`
            : '';
        srPill.textContent = `超分 · ${modeInfo.label}${resPart}`;
      } else {
        srPill.classList.add('hidden');
      }
    }

    if (!isOn && srCompareEnabled) {
      srCompareEnabled = false;
      if (srCompareToggle) srCompareToggle.checked = false;
    }
    syncCompareOverlayGeometry();
  }

  superResEngine = new SuperResEngine(srCanvas, video, srConfig, {
    onMetricsChange: (metrics) => {
      if (isDestroyed) return;
      srMetricsState = metrics;
      updateSuperResUI(metrics);
    },
    onUnsupported: (msg) => {
      if (!isDestroyed) showToast(msg, { duration: 4000 });
    },
  });
  window.__ANIMER_SUPERRES_ENGINE__ = superResEngine;
  updateSuperResUI(superResEngine.getDebugState());

  function fitAudioPopoverHeight() {
    if (!audioPopover || !stage || !ctrlAudioBtn) return;
    const stageRect = stage.getBoundingClientRect();
    const anchorRect = ctrlAudioBtn.getBoundingClientRect();
    if (!stageRect.height || !anchorRect.height) return;
    const popoverBottomY = anchorRect.bottom - 44;
    const available = Math.max(160, Math.floor(popoverBottomY - stageRect.top - 8));
    audioPopover.style.maxHeight = `${Math.min(390, available)}px`;
  }

  function stopAudioSpectrumLoop() {
    if (audioSpectrumRaf !== null) {
      cancelAnimationFrame(audioSpectrumRaf);
      audioSpectrumRaf = null;
    }
  }

  function startAudioSpectrumLoop() {
    if (audioSpectrumRaf !== null || !audioSpectrumCanvas || isDestroyed) return;
    const ctx2d = audioSpectrumCanvas.getContext('2d');
    if (!ctx2d) return;

    const draw = (ts) => {
      if (isDestroyed || audioPopover.classList.contains('hidden') || activeAudioTab !== 'eq') {
        audioSpectrumRaf = null;
        return;
      }
      audioSpectrumRaf = requestAnimationFrame(draw);
      if (ts - audioSpectrumLastTs < 33) return; // ~30fps low-CPU spectrum meter
      audioSpectrumLastTs = ts;

      const w = audioSpectrumCanvas.width;
      const h = audioSpectrumCanvas.height;
      ctx2d.clearRect(0, 0, w, h);

      const bars = audioEngine ? audioEngine.getSpectrumBars(20) : new Array(20).fill(0);
      const gap = 3;
      const padX = 6;
      const barW = Math.max(4, (w - padX * 2 - gap * (bars.length - 1)) / bars.length);
      const isBypass = Boolean(audioStatusState?.abBypass || !audioEngine?.isEnhancementRequested());

      for (let i = 0; i < bars.length; i++) {
        const val = bars[i];
        const barH = Math.max(3, Math.round(val * (h - 10)));
        const x = padX + i * (barW + gap);
        const y = h - 4 - barH;
        ctx2d.fillStyle = isBypass
          ? 'rgba(255, 255, 255, 0.28)'
          : `rgba(${Math.round(48 + i * 3)}, ${Math.round(209 - i * 3)}, 210, ${0.42 + val * 0.55})`;
        ctx2d.beginPath();
        if (typeof ctx2d.roundRect === 'function') {
          ctx2d.roundRect(x, y, barW, barH, 2);
        } else {
          ctx2d.rect(x, y, barW, barH);
        }
        ctx2d.fill();
      }
    };
    audioSpectrumRaf = requestAnimationFrame(draw);
  }

  function syncAudioControlsFromConfig() {
    const normEl = container.querySelector('#audio-norm-toggle');
    if (normEl) normEl.checked = Boolean(audioConfig.loudnessNorm);
    const boostEl = container.querySelector('#audio-boost');
    const boostVal = container.querySelector('#audio-val-boost');
    if (boostEl) boostEl.value = String(audioConfig.boost);
    if (boostVal) boostVal.textContent = `${Math.round(audioConfig.boost * 100)}%`;
    const clarityEl = container.querySelector('#audio-clarity');
    const clarityVal = container.querySelector('#audio-val-clarity');
    if (clarityEl) clarityEl.value = String(audioConfig.clarity);
    if (clarityVal) clarityVal.textContent = `${Math.round(audioConfig.clarity * 100)}%`;
    const spatialEl = container.querySelector('#audio-spatial');
    const spatialVal = container.querySelector('#audio-val-spatial');
    if (spatialEl) spatialEl.value = String(audioConfig.spatial);
    if (spatialVal) spatialVal.textContent = `${Math.round(audioConfig.spatial * 100)}%`;

    for (let i = 0; i < AUDIO_EQ_BANDS.length; i++) {
      const inp = audioPopover.querySelector(`[data-audio-eq-idx="${i}"]`);
      const lbl = container.querySelector(`#audio-eq-val-${i}`);
      const g = Number(audioConfig.eqGains[i] || 0);
      if (inp) inp.value = String(g);
      if (lbl) lbl.textContent = `${g >= 0 ? '+' : ''}${g.toFixed(1)} dB`;
    }
    const customTag = container.querySelector('#audio-eq-custom-tag');
    if (customTag) {
      customTag.classList.toggle('tag-gold', Boolean(audioConfig.eqCustomized));
      customTag.textContent = audioConfig.eqCustomized ? '已微调曲线' : '预设曲线';
    }
  }

  function updateAudioUI(state = audioStatusState) {
    const presetInfo = AUDIO_PRESET_MAP[audioConfig.mode] || AUDIO_PRESETS[0];
    const requested = Boolean(audioEngine?.isEnhancementRequested());
    const abBypass = Boolean(state?.abBypass);
    const activeVisual = requested && !abBypass;

    ctrlAudioBtn?.classList.toggle('active', activeVisual);
    audioPopover.querySelectorAll('[data-audio-mode]').forEach((btn) => {
      btn.classList.toggle('active', btn.getAttribute('data-audio-mode') === audioConfig.mode);
    });

    if (audioAbBtn) {
      audioAbBtn.classList.toggle('active', abBypass);
      audioAbBtn.textContent = abBypass ? '原声对比中' : 'A/B 原声';
      audioAbBtn.disabled = !requested;
    }

    if (audioStatusBadge) {
      audioStatusBadge.classList.toggle('active', activeVisual && !state?.blockedByNativeHls);
      if (state?.unsupported) {
        audioStatusBadge.textContent = 'Web Audio 不可用';
      } else if (state?.blockedByNativeHls) {
        audioStatusBadge.textContent = '原生 HLS 原声';
      } else if (!requested) {
        audioStatusBadge.textContent = '原声直出';
      } else if (abBypass) {
        audioStatusBadge.textContent = 'A/B 原声直出';
      } else if (state?.pendingGesture) {
        audioStatusBadge.textContent = '点击激活 DSP';
      } else if (state?.active && state?.sampleRate) {
        audioStatusBadge.textContent = `${presetInfo.shortLabel} · ${Math.round(state.sampleRate / 1000)}kHz`;
      } else {
        audioStatusBadge.textContent = `${presetInfo.label} · 就绪`;
      }
    }

    const audioPill = container.querySelector('#player-audio-pill');
    if (audioPill) {
      if (requested) {
        audioPill.classList.remove('hidden');
        const parts = [presetInfo.label];
        if (audioConfig.boost > 1.01) parts.push(`${Math.round(audioConfig.boost * 100)}%`);
        if (audioConfig.loudnessNorm && audioConfig.mode !== 'night') parts.push('响度平衡');
        if (abBypass) {
          audioPill.textContent = '音质 · 原声对比中';
        } else if (state?.blockedByNativeHls) {
          audioPill.textContent = '音质 · 原生直出';
        } else {
          audioPill.textContent = `音质 · ${parts.join(' · ')}`;
        }
      } else {
        audioPill.classList.add('hidden');
      }
    }
  }

  audioEngine = new AudioEnhanceEngine(video, audioConfig, {
    onStatusChange: (state) => {
      if (isDestroyed) return;
      audioStatusState = state;
      updateAudioUI(state);
    },
    onUnsupported: (msg) => {
      if (!isDestroyed) showToast(msg, { duration: 4000 });
    },
  });
  window.__ANIMER_AUDIO_ENGINE__ = audioEngine;
  audioStatusState = audioEngine.getDebugState();
  updateAudioUI(audioStatusState);

  function maybeReloadForWebkitAudio() {
    if (
      !isDestroyed &&
      currentEpisode &&
      currentStream?.type === 'hls' &&
      audioEngine?.isEnhancementRequested() &&
      audioEngine?.isBlockedByNativeHls()
    ) {
      const keepTime = Number(video.currentTime || 0);
      showToast('正在切换 MSE 通道以启用实时音质增强…', { duration: 2400 });
      loadEpisodeStream(currentEpisode, { preserveTime: keepTime, isAutoFailover: false });
    }
  }

  function persistAudioSettings() {
    api
      .updateSettings({
        audioMode: audioConfig.mode,
        audioBoost: audioConfig.boost,
        audioLoudnessNorm: audioConfig.loudnessNorm,
        audioClarity: audioConfig.clarity,
        audioSpatial: audioConfig.spatial,
        audioEqGains: [...audioConfig.eqGains],
        audioEqCustomized: audioConfig.eqCustomized,
      })
      .catch(() => {});
  }

  function setAudioPreset(nextMode, { persist = true, showOsdMsg = true } = {}) {
    const preset = AUDIO_PRESET_MAP[nextMode];
    if (!preset) return;
    audioConfig.mode = preset.id;
    audioConfig.eqGains = [...preset.eq];
    audioConfig.clarity = preset.clarity;
    audioConfig.spatial = preset.spatial;
    audioConfig.loudnessNorm = Boolean(preset.loudnessNorm);
    audioConfig.eqCustomized = false;
    if (preset.id === 'off') {
      audioConfig.boost = 1.0;
    }
    audioStatusState = audioEngine?.setConfig({ ...audioConfig, abBypass: false }) || null;
    syncAudioControlsFromConfig();
    updateAudioUI(audioStatusState);
    if (persist) persistAudioSettings();
    if (showOsdMsg) {
      showOsd(preset.id === 'off' ? '音质增强：原声直出' : `音质增强：${preset.label}`);
    }
    maybeReloadForWebkitAudio();
  }

  function setSuperResMode(nextMode, { persist = true, showOsdMsg = true } = {}) {
    if (!SUPER_RES_MODE_MAP[nextMode]) return;
    srConfig.mode = nextMode;
    srMetricsState = superResEngine?.setConfig({ mode: nextMode }) || null;
    if (nextMode === 'off') {
      srCompareEnabled = false;
      if (srCompareToggle) srCompareToggle.checked = false;
      superResEngine?.setCompareSplit(null);
    } else if (srCompareEnabled) {
      superResEngine?.setCompareSplit(srCompareRatio);
    }
    updateSuperResUI(srMetricsState);
    if (persist) {
      api.updateSettings({ superResMode: nextMode }).catch(() => {});
    }
    if (showOsdMsg) {
      const label = SUPER_RES_MODE_MAP[nextMode]?.label || nextMode;
      showOsd(nextMode === 'off' ? '超分辨率：已关闭' : `超分辨率：${label}`);
    }
  }

  function showOsd(text) {
    osdEl.textContent = text;
    osdEl.classList.add('visible');
    clearTimeout(osdTimer);
    osdTimer = setTimeout(() => osdEl.classList.remove('visible'), 1100);
  }

  function showLoading(msg) {
    clearTimeout(waitingOverlayTimer);
    loadingText.textContent = msg;
    loadingOverlay.classList.remove('hidden');
  }

  function scheduleBufferingOverlay(msg = '正在缓冲视频流…') {
    clearTimeout(waitingOverlayTimer);
    waitingOverlayTimer = setTimeout(() => {
      if (isDestroyed || video.paused || video.ended || video.readyState >= 3) return;
      loadingText.textContent = msg;
      loadingOverlay.classList.remove('hidden');
    }, 350);
  }

  function hideLoading() {
    clearTimeout(waitingOverlayTimer);
    loadingOverlay.classList.add('hidden');
  }

  function resetControlsHideTimer() {
    const wasHidden = stage.classList.contains('controls-hidden');
    stage.classList.remove('controls-hidden');
    if (wasHidden) {
      updateTimeUI({ force: true });
    }
    clearTimeout(hideControlsTimer);
    if (!video.paused && !isScrubbing) {
      hideControlsTimer = setTimeout(() => {
        if (
          !video.paused &&
          !isScrubbing &&
          speedPopover.classList.contains('hidden') &&
          dmkPopover.classList.contains('hidden') &&
          superResPopover.classList.contains('hidden') &&
          audioPopover.classList.contains('hidden')
        ) {
          stage.classList.add('controls-hidden');
        }
      }, 2800);
    }
  }

  function getProgressPayload() {
    if (!currentEpisode) return null;
    const pos = Number.isFinite(video.currentTime) ? Number(video.currentTime.toFixed(1)) : 0;
    const dur = Number.isFinite(video.duration) ? Number(video.duration.toFixed(1)) : 0;
    return {
      anime_id: animeId,
      episode_number: Number(currentEpisode.number),
      episode_title: currentEpisode.title || '',
      anime_title: anime.title || '',
      anime_title_cn: anime.titleCn || '',
      cover: anime.cover || '',
      source_id: currentSourceId || '',
      source_name: currentSourceName || '',
      route_name: currentRoutes[currentRouteIndex]?.name || '',
      stream_url: currentEpisode.url || '',
      position_sec: pos,
      duration_sec: dur,
    };
  }

  function syncPlayerFavButton() {
    const btn = container.querySelector('#player-fav-btn');
    if (!btn) return;
    btn.classList.toggle('is-fav-active', Boolean(playerFavRecord));
    btn.textContent = playerFavRecord
      ? `★ ${FAV_STATUS_LABEL[playerFavRecord.status] || '已追番'}`
      : '+ 追番';
  }

  function buildFavoritePayload(status) {
    return {
      anime_id: animeId,
      title: anime.title || playerFavRecord?.title || '',
      title_cn: anime.titleCn || playerFavRecord?.title_cn || '',
      cover: anime.cover || playerFavRecord?.cover || '',
      score: Number(anime.score || playerFavRecord?.score || 0),
      total_eps: Number(anime.totalEpisodes || playerFavRecord?.total_eps || 0),
      air_date: anime.airDate || playerFavRecord?.air_date || '',
      status,
    };
  }

  function isCurrentEpisodeFinale() {
    if (!currentEpisode) return false;
    const epNum = Number(currentEpisode.number || 0);
    const totalEps = Number(anime.totalEpisodes || playerFavRecord?.total_eps || 0);
    if (totalEps > 0 && epNum >= totalEps) return true;
    const routeEps = currentRoutes[currentRouteIndex]?.episodes || [];
    const maxRouteEp = routeEps.reduce((m, e) => Math.max(m, Number(e.number || 0)), 0);
    return totalEps === 0 && maxRouteEp >= 2 && epNum >= maxRouteEp && !getNextEpisodeObj();
  }

  async function maybeAutoTrackFavoriteStatus(payload, { isEnded = false } = {}) {
    if (!autoTrackFavorites || !playerFavRecord || isDestroyed) return;
    const curStatus = playerFavRecord.status;

    // 1. Promote 'plan' or 'dropped' -> 'watching' after watching >= 15s
    if (!hasAutoPromotedWatching && (curStatus === 'plan' || curStatus === 'dropped') && (payload?.position_sec >= 15 || isEnded)) {
      hasAutoPromotedWatching = true;
      try {
        const res = await api.upsertFavorite(buildFavoritePayload('watching'));
        if (!isDestroyed && res.item) {
          playerFavRecord = res.item;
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
    if (!hasAutoMarkedCompleted && nearEnd && curStatus === 'watching' && isCurrentEpisodeFinale()) {
      hasAutoMarkedCompleted = true;
      try {
        const res = await api.upsertFavorite(buildFavoritePayload('completed'));
        if (!isDestroyed && res.item) {
          playerFavRecord = res.item;
          syncPlayerFavButton();
          showToast(`本季已看完，「${animeTitle}」已自动标记为「看过」`, { duration: 4200 });
        }
      } catch {
        // ignore non-critical status sync error
      }
    }
  }

  async function persistProgress(force = false) {
    const payload = getProgressPayload();
    if (!payload) return;
    if (!force && Math.abs(payload.position_sec - lastSavedSec) < 2) return;
    lastSavedSec = payload.position_sec;
    progressMap.set(payload.episode_number, { ...payload, updated_at: Date.now() });
    try {
      await api.saveProgress(payload);
    } catch {
      // ignore transient save error
    }
    maybeAutoTrackFavoriteStatus(payload, { isEnded: false });
  }

  function persistProgressBeacon() {
    const payload = getProgressPayload();
    if (payload && payload.position_sec > 0.5) {
      api.saveProgressBeacon(payload);
    }
  }

  function scheduleDebouncedProgressPersist() {
    clearTimeout(seekPersistTimer);
    seekPersistTimer = setTimeout(() => {
      if (!isDestroyed) persistProgress(true);
    }, 800);
  }

  function getNextEpisodeObj() {
    const eps = currentRoutes[currentRouteIndex]?.episodes || [];
    const idx = eps.findIndex((e) => Number(e.number) === Number(currentEpisode?.number));
    return idx >= 0 && idx + 1 < eps.length ? eps[idx + 1] : null;
  }

  function maybePrewarmNextEpisode(cur, dur) {
    if (!currentSourceId || !dur || dur <= 15) return;
    if (cur / dur < 0.7 && dur - cur > 150) return;
    const nextEp = getNextEpisodeObj();
    if (!nextEp?.url) return;
    const key = `${currentSourceId}::${nextEp.url}`;
    if (prefetchedNextKey === key) return;
    prefetchedNextKey = key;
    api.prefetchEpisodeStream(currentSourceId, nextEp.url, { prewarmHls: true });
  }

  function renderScrubberRatio(ratio, curSec, durSec) {
    const clamped = Math.max(0, Math.min(1, ratio));
    const pct = clamped * 100;
    scrubberPlayed.style.transform = `scaleX(${clamped})`;
    scrubberThumbPos.style.transform = `translate3d(${pct}%, 0, 0)`;
    const label = `${formatTime(curSec)} / ${formatTime(durSec)}`;
    if (label !== lastTimeLabel) {
      lastTimeLabel = label;
      timeReadout.textContent = label;
    }
  }

  function updateSkipOpAndEd(cur, dur) {
    if (skipOpFloatingBtn) {
      const shouldShow =
        showSkipOpPill &&
        !opSkippedThisEp &&
        dur > skipOpSeconds + 20 &&
        cur >= 1 &&
        cur <= skipOpSeconds + 45;
      skipOpFloatingBtn.classList.toggle('hidden', !shouldShow);
    }

    if (
      autoSkipEdSeconds > 0 &&
      autoPlayNext &&
      !edAutoSkippedThisEp &&
      !video.paused &&
      dur > autoSkipEdSeconds + 120 &&
      dur - cur <= autoSkipEdSeconds &&
      dur - cur > 3
    ) {
      const nextEp = getNextEpisodeObj();
      if (nextEp) {
        edAutoSkippedThisEp = true;
        clearTimeout(edSkipCountdownTimer);
        showToast('已进入片尾，即将自动跳转下一集…', {
          duration: 3800,
          actionLabel: '取消本次',
          onAction: () => {
            clearTimeout(edSkipCountdownTimer);
            edSkipCountdownTimer = null;
          },
        });
        edSkipCountdownTimer = setTimeout(() => {
          edSkipCountdownTimer = null;
          if (!isDestroyed) playNextEpisode();
        }, 3500);
      }
    }
  }

  function updateMediaSessionMetadata() {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator) || typeof window.MediaMetadata !== 'function') {
      return;
    }
    try {
      const epLabel = currentEpisode?.title || `第 ${currentEpisode?.number || 1} 话`;
      const rawCover = anime.coverLarge || anime.cover || '/img/app-icon.png';
      let absCover = rawCover;
      try {
        absCover = new URL(rawCover, window.location.origin).href;
      } catch {
        // keep raw
      }
      navigator.mediaSession.metadata = new window.MediaMetadata({
        title: `${animeTitle} · ${epLabel}`,
        artist: currentSourceName || 'Animer',
        album: animeTitle,
        artwork: [{ src: absCover, sizes: '512x512', type: 'image/jpeg' }],
      });
    } catch {
      // ignore unsupported MediaMetadata errors
    }
  }

  function updateMediaSessionPosition(force = false) {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator) || typeof navigator.mediaSession.setPositionState !== 'function') {
      return;
    }
    const now = Date.now();
    if (!force && now - lastMediaSessionPosTs < 3000) return;
    const dur = Number(video.duration);
    const pos = Number(video.currentTime);
    const rate = Number(video.playbackRate) || 1;
    if (!Number.isFinite(dur) || dur <= 0 || !Number.isFinite(pos) || pos < 0 || pos > dur) return;
    lastMediaSessionPosTs = now;
    try {
      navigator.mediaSession.setPositionState({ duration: dur, playbackRate: rate, position: pos });
    } catch {
      // ignore out-of-range position errors during stream switch
    }
  }

  function persistVolumeState(immediate = false) {
    const save = () => {
      volumePersistTimer = null;
      if (isDestroyed) return;
      api
        .updateSettings({
          playerVolume: Number(Math.max(0, Math.min(1, video.volume)).toFixed(2)),
          playerMuted: Boolean(video.muted),
        })
        .catch(() => {});
    };
    clearTimeout(volumePersistTimer);
    if (immediate) save();
    else volumePersistTimer = setTimeout(save, 400);
  }

  function updateTimeUI({ force = false } = {}) {
    const dur = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
    const rawCur = Number.isFinite(video.currentTime) ? video.currentTime : 0;

    if (!isScrubbing && dur > 0) {
      maybePrewarmNextEpisode(rawCur, dur);
      updateSkipOpAndEd(rawCur, dur);
      updateMediaSessionPosition(false);
    }

    // Skip DOM updates while controls are hidden for zero main-thread/compositor overhead
    if (!force && !isScrubbing && stage.classList.contains('controls-hidden')) {
      return;
    }

    const cur = isScrubbing && dur > 0 ? scrubRatio * dur : pendingSeekTarget !== null ? pendingSeekTarget : rawCur;
    const ratio = dur > 0 ? Math.min(1, Math.max(0, cur / dur)) : 0;
    renderScrubberRatio(ratio, cur, dur);

    if (dur > 0 && video.buffered.length > 0) {
      let bufEnd = video.buffered.end(video.buffered.length - 1);
      for (let i = 0; i < video.buffered.length; i++) {
        const s = video.buffered.start(i);
        const e = video.buffered.end(i);
        if (rawCur >= s - 0.5 && rawCur <= e + 0.5) {
          bufEnd = e;
          break;
        }
      }
      scrubberBuffered.style.transform = `scaleX(${Math.min(1, Math.max(0, bufEnd / dur))})`;
    } else if (dur === 0) {
      scrubberBuffered.style.transform = 'scaleX(0)';
    }
  }

  function setSpeed(rate, { persist = true, showOsdMsg = true } = {}) {
    const clamped = Math.max(0.5, Math.min(2.0, Number(rate) || 1.0));
    currentPlaybackRate = clamped;
    video.playbackRate = clamped;
    ctrlSpeedBtn.textContent = `${clamped.toFixed(clamped % 1 === 0 ? 1 : 2)}×`;
    speedPopover.querySelectorAll('.speed-option').forEach((btn) => {
      btn.classList.toggle('active', Math.abs(Number(btn.getAttribute('data-speed')) - clamped) < 0.01);
    });
    updateMediaSessionPosition(true);
    if (persist) {
      api.updateSettings({ playerPlaybackRate: clamped }).catch(() => {});
    }
    if (showOsdMsg) {
      showOsd(`倍速 ${clamped}×`);
    }
  }

  async function togglePictureInPicture() {
    if (video.readyState < 1) {
      showToast('请等待视频加载完成后再开启画中画');
      return;
    }
    try {
      if (document.pictureInPictureElement === video) {
        await document.exitPictureInPicture();
        return;
      }
      if (video.webkitPresentationMode === 'picture-in-picture' && typeof video.webkitSetPresentationMode === 'function') {
        video.webkitSetPresentationMode('inline');
        return;
      }
      if (
        typeof video.webkitSetPresentationMode === 'function' &&
        typeof video.webkitSupportsPresentationMode === 'function' &&
        video.webkitSupportsPresentationMode('picture-in-picture')
      ) {
        video.webkitSetPresentationMode('picture-in-picture');
        return;
      }
      if (document.pictureInPictureEnabled && typeof video.requestPictureInPicture === 'function') {
        await video.requestPictureInPicture();
        return;
      }
      showToast(
        window.__ANIMER_NATIVE_MACOS__
          ? '当前视频暂不支持画中画，可使用顶栏「窗口置顶」(⌘⌥T) 悬浮播放'
          : '当前浏览器暂不支持画中画模式'
      );
    } catch (err) {
      showToast(`画中画切换失败：${err?.message || '不受支持'}`);
    }
  }

  function togglePlay() {
    if (video.paused) {
      video.play().catch(() => {});
    } else {
      video.pause();
    }
  }

  function seekBy(deltaSec) {
    if (!Number.isFinite(video.duration) || video.duration <= 0) return;
    const now = performance.now();
    const isBurst = now - lastSeekTapTs < 240 && pendingSeekTarget !== null;
    lastSeekTapTs = now;

    const baseTime = isBurst ? pendingSeekTarget : Number(video.currentTime || 0);
    const target = Math.max(0, Math.min(video.duration - 0.1, baseTime + deltaSec));
    pendingSeekTarget = target;
    pendingSeekDelta = isBurst ? pendingSeekDelta + deltaSec : deltaSec;

    const totalDelta = pendingSeekDelta;
    showOsd(`${totalDelta >= 0 ? '快进' : '快退'} ${Math.abs(totalDelta)} 秒 (${formatTime(target)})`);
    updateTimeUI({ force: true });

    const commitSeek = () => {
      if (isDestroyed || pendingSeekTarget === null) return;
      const finalTarget = pendingSeekTarget;
      pendingSeekTarget = null;
      pendingSeekDelta = 0;
      video.currentTime = finalTarget;
      updateTimeUI({ force: true });
      scheduleDebouncedProgressPersist();
    };

    clearTimeout(seekCommitTimer);
    if (!isBurst) {
      // Apply first tap immediately for crisp single-tap feel, while keeping pendingSeekTarget briefly for bursts
      video.currentTime = target;
      scheduleDebouncedProgressPersist();
      seekCommitTimer = setTimeout(() => {
        pendingSeekTarget = null;
        pendingSeekDelta = 0;
      }, 240);
    } else {
      // Coalesce rapid follow-up taps into one clean decoder seek
      seekCommitTimer = setTimeout(commitSeek, 110);
    }
  }

  function toggleFullscreen() {
    const fsEl = document.fullscreenElement || document.webkitFullscreenElement;
    if (!fsEl) {
      if (stage.requestFullscreen) {
        stage.requestFullscreen().catch(() => {});
      } else if (stage.webkitRequestFullscreen) {
        stage.webkitRequestFullscreen();
      }
    } else if (document.exitFullscreen) {
      document.exitFullscreen().catch(() => {});
    } else if (document.webkitExitFullscreen) {
      document.webkitExitFullscreen();
    }
  }

  function toggleTheater() {
    theaterMode = !theaterMode;
    container.querySelector('#player-layout')?.classList.toggle('theater-mode', theaterMode);
    container.querySelector('#ctrl-theater')?.classList.toggle('active', theaterMode);
    showOsd(theaterMode ? '已进入宽屏模式' : '已退出宽屏模式');
  }

  function openDanmakuSideTab() {
    activeSideTab = 'danmaku';
    container.querySelectorAll('#player-side-tabs .side-tab-btn').forEach((b) => {
      b.classList.toggle('active', b.getAttribute('data-side') === 'danmaku');
    });
    sideTabsIndicator.sync(true);
    renderSidePanel();
  }

  function getDanmakuSourceShortLabel(src) {
    if (src === 'bilibili') return 'B站';
    if (src === 'animeko') return 'Animeko 公益库';
    if (src === 'tencent') return '腾讯视频';
    if (src === 'iqiyi') return '爱奇艺';
    if (src === 'gamer') return '巴哈姆特';
    if (src === 'dandanplay') return '弹弹play';
    if (src === 'local-xml') return '本地XML';
    if (src === 'demo') return '演示';
    return '';
  }

  function updateDanmakuStatusPill() {
    const pill = container.querySelector('#player-danmaku-pill');
    if (!pill) return;
    const processedLen = danmakuEngine ? danmakuEngine.getProcessedComments().length : (danmakuData.comments || []).length;
    const src = danmakuData.source || 'none';
    const srcLabel = getDanmakuSourceShortLabel(src);

    pill.className = 'tag dmk-status-pill';
    if (danmakuLoading) {
      pill.textContent = '弹幕加载中…';
      return;
    }
    if (!dmkConfig.enabled) {
      pill.textContent = `弹幕已关闭 (${processedLen})`;
      return;
    }
    if (processedLen > 0) {
      const cls =
        ['bilibili', 'animeko', 'tencent', 'iqiyi', 'gamer', 'dandanplay'].includes(src)
          ? 'tag-ok'
          : src === 'local-xml'
            ? 'tag-blue'
            : 'tag-gold';
      pill.classList.add(cls);
      pill.textContent = srcLabel ? `弹幕 ${processedLen} 条 · ${srcLabel}` : `弹幕 ${processedLen} 条`;
      return;
    }
    pill.classList.add('tag-gold');
    pill.textContent = '弹幕未命中 · 点此排查';
  }

  function toggleDanmaku() {
    dmkConfig.enabled = !dmkConfig.enabled;
    danmakuEngine?.updateConfig({ enabled: dmkConfig.enabled });
    ctrlDmkToggle.classList.toggle('active', dmkConfig.enabled);
    api.updateSettings({ danmakuEnabled: dmkConfig.enabled }).catch(() => {});
    updateDanmakuStatusPill();
    showOsd(dmkConfig.enabled ? '弹幕已开启' : '弹幕已关闭');
  }

  function syncDanmakuTabCount() {
    const tabBtn = container.querySelector('#side-tab-danmaku');
    const processedLen = danmakuEngine ? danmakuEngine.getProcessedComments().length : (danmakuData.comments || []).length;
    if (tabBtn) tabBtn.textContent = `弹幕 (${processedLen})`;
    const shieldBtn = container.querySelector('#dmk-open-shield-panel');
    if (shieldBtn) shieldBtn.textContent = `管理关键词 / 正则屏蔽词 (${dmkConfig.shieldRules.length}) →`;
    updateDanmakuStatusPill();
  }

  function addDanmakuSearchHistory(keyword) {
    const kw = String(keyword || '').trim();
    if (!kw) return;
    danmakuSearchHistory = [kw, ...danmakuSearchHistory.filter((x) => x !== kw)].slice(0, 8);
    api.updateSettings({ danmakuSearchHistory }).catch(() => {});
  }

  function addShieldRule(rawRule) {
    const rule = String(rawRule || '').trim();
    if (!rule) return false;
    if (dmkConfig.shieldRules.includes(rule)) {
      showToast('该屏蔽规则已存在');
      return false;
    }
    dmkConfig.shieldRules = [rule, ...dmkConfig.shieldRules];
    danmakuEngine?.updateConfig({ shieldRules: [...dmkConfig.shieldRules] });
    api.updateSettings({ danmakuShieldRules: dmkConfig.shieldRules }).catch(() => {});
    syncDanmakuTabCount();
    if (activeSideTab === 'danmaku') renderSidePanel();
    return true;
  }

  function removeShieldRule(rule) {
    dmkConfig.shieldRules = dmkConfig.shieldRules.filter((r) => r !== rule);
    danmakuEngine?.updateConfig({ shieldRules: [...dmkConfig.shieldRules] });
    api.updateSettings({ danmakuShieldRules: dmkConfig.shieldRules }).catch(() => {});
    syncDanmakuTabCount();
    if (activeSideTab === 'danmaku') renderSidePanel();
  }

  async function loadDanmakuForCurrentEpisode() {
    if (!currentEpisode) return;
    const targetEpNum = Number(currentEpisode.number);
    const isDemoSource = currentSourceId === 'animer-builtin-demo';
    const tabBtn = container.querySelector('#side-tab-danmaku');
    danmakuLoading = true;
    if (tabBtn) tabBtn.textContent = '弹幕 (…)';
    updateDanmakuStatusPill();

    try {
      const res = await api.matchDanmaku({
        animeId,
        title: anime.title,
        titleCn: anime.titleCn,
        episode: targetEpNum,
        demo: isDemoSource,
      });
      if (isDestroyed || Number(currentEpisode?.number) !== targetEpNum) return;
      danmakuLoading = false;
      danmakuData = res;
      dmkConfig.offsetSec = Number(res.offsetSec || 0);
      danmakuEngine?.updateConfig({ offsetSec: dmkConfig.offsetSec });
      danmakuEngine?.setComments(res.comments || []);
      syncDanmakuTabCount();
      if (activeSideTab === 'danmaku') renderSidePanel();
    } catch (err) {
      if (isDestroyed || Number(currentEpisode?.number) !== targetEpNum) return;
      danmakuLoading = false;
      danmakuData = {
        matched: false,
        source: 'none',
        mode: 'empty',
        count: 0,
        comments: [],
        error: err?.message || '弹幕请求失败',
        diagnostics: [{ provider: 'client', label: '客户端请求', ok: false, count: 0, detail: err?.message || '网络异常' }],
      };
      danmakuEngine?.setComments([]);
      syncDanmakuTabCount();
      if (activeSideTab === 'danmaku') renderSidePanel();
    }
  }

  function makeRouteKey(sourceId, candidateId, routeName) {
    return `${sourceId || ''}::${candidateId || ''}::${routeName || ''}`;
  }

  function resetFailoverState(epNum = null) {
    clearTimeout(startupTimeoutTimer);
    startupTimeoutTimer = null;
    isFailovering = false;
    failoverState = {
      epNum: epNum !== null ? Number(epNum) : null,
      triedKeys: new Set(),
      failedKeys: new Set(),
      attempts: 0,
      log: [],
    };
  }

  function openSourcesSideTab() {
    activeSideTab = 'sources';
    container.querySelectorAll('#player-side-tabs .side-tab-btn').forEach((b) => {
      b.classList.toggle('active', b.getAttribute('data-side') === 'sources');
    });
    sideTabsIndicator.sync(true);
    renderSidePanel();
  }

  async function ensureRoutesForCandidate(sourceId, cand) {
    if (!cand) return [];
    if (Array.isArray(cand.routes) && cand.routes.length > 0) return cand.routes;
    const key = `${sourceId}::${cand.id}`;
    if (routeDetailCache.has(key)) return routeDetailCache.get(key);
    const det = await api.getSourceDetail(sourceId, cand.id);
    const routes = det.routes || [];
    routeDetailCache.set(key, routes);
    return routes;
  }

  async function findNextFailoverTarget(epNum) {
    const targetNum = Number(epNum);

    // Step A: Try other untried routes within the current source first (zero extra API calls)
    for (let rIdx = 0; rIdx < currentRoutes.length; rIdx++) {
      if (rIdx === currentRouteIndex) continue;
      const route = currentRoutes[rIdx];
      const rKey = makeRouteKey(currentSourceId, currentCandidateId, route?.name || '');
      if (failoverState.triedKeys.has(rKey)) continue;
      const eps = route?.episodes || [];
      const epMatch = eps.find((e) => Number(e.number) === targetNum);
      if (epMatch) {
        return {
          sourceId: currentSourceId,
          sourceName: currentSourceName,
          candidateId: currentCandidateId,
          candidateTitle: currentCandidateTitle,
          routes: currentRoutes,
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
      if (isDestroyed) return null;
      const cand = src.items[0];
      if (!cand) continue;
      let routes = [];
      try {
        routes = await ensureRoutesForCandidate(src.sourceId, cand);
      } catch {
        continue;
      }
      if (isDestroyed) return null;
      for (let rIdx = 0; rIdx < routes.length; rIdx++) {
        const route = routes[rIdx];
        const rKey = makeRouteKey(src.sourceId, String(cand.id || ''), route?.name || '');
        if (failoverState.triedKeys.has(rKey)) continue;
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
      if (!isDestroyed) {
        currentBinding = res.binding || null;
        session.binding = currentBinding;
      }
    } catch {
      // ignore non-critical binding failure
    }
  }

  async function handleStreamFailure(reason, { myLoadSeq, preserveTime = null, epObj = currentEpisode } = {}) {
    if (isDestroyed || myLoadSeq !== streamLoadSeq || isFailovering) return;
    clearTimeout(startupTimeoutTimer);
    startupTimeoutTimer = null;

    const failedRouteName = currentRoutes[currentRouteIndex]?.name || '默认线路';
    const failedKey = makeRouteKey(currentSourceId, currentCandidateId, failedRouteName);
    failoverState.triedKeys.add(failedKey);
    failoverState.failedKeys.add(failedKey);
    failoverState.log.push({
      sourceId: currentSourceId,
      sourceName: currentSourceName || currentSourceId,
      routeName: failedRouteName,
      reason: String(reason || '播放异常'),
    });

    const keepTime =
      preserveTime !== null && preserveTime > 1
        ? preserveTime
        : Number.isFinite(video.currentTime) && video.currentTime > 1
          ? video.currentTime
          : lastAttemptResumeAt;

    if (autoFailoverEnabled && failoverState.attempts < MAX_AUTO_FAILOVER_HOPS && epObj) {
      isFailovering = true;
      showLoading(`当前线路异常（${reason}），正在自动查找备用线路/动漫源…`);
      let nextTarget = null;
      try {
        nextTarget = await findNextFailoverTarget(epObj.number);
      } finally {
        isFailovering = false;
      }
      if (isDestroyed || myLoadSeq !== streamLoadSeq) return;

      if (nextTarget) {
        failoverState.attempts += 1;
        currentSourceId = nextTarget.sourceId;
        currentSourceName = nextTarget.sourceName;
        currentCandidateId = nextTarget.candidateId;
        currentCandidateTitle = nextTarget.candidateTitle;
        currentRoutes = nextTarget.routes;
        currentRouteIndex = nextTarget.routeIndex;
        session.sourceId = currentSourceId;
        session.sourceName = currentSourceName;
        session.candidateId = currentCandidateId;
        session.candidateTitle = currentCandidateTitle;
        session.routes = currentRoutes;
        session.routeIndex = currentRouteIndex;

        const nextRouteName = currentRoutes[currentRouteIndex]?.name || '备用线路';
        showOsd(`自动容灾 (${failoverState.attempts}/${MAX_AUTO_FAILOVER_HOPS})：切换至 ${currentSourceName} · ${nextRouteName}`);
        await loadEpisodeStream(nextTarget.episode, { preserveTime: keepTime, isAutoFailover: true });
        return;
      }
    }

    // All failover options exhausted or auto-failover disabled
    hideLoading();
    const triedCount = failoverState.log.length;
    const summaryMsg =
      triedCount > 1
        ? `已尝试 ${triedCount} 条线路均失败（最近原因：${reason}）`
        : `${reason}`;

    container.querySelector('#player-stream-meta').innerHTML = `
      <span class="tag tag-err">播放异常</span>
      <span>${escapeHtml(summaryMsg)}</span>
      <button type="button" class="btn btn-sm" id="meta-open-sources-btn" style="height:24px;padding:0 8px;font-size:11.5px">手动换源</button>
    `;
    container.querySelector('#meta-open-sources-btn')?.addEventListener('click', openSourcesSideTab);

    showToast(`播放失败：${summaryMsg}`, {
      duration: 6000,
      actionLabel: '打开换源',
      onAction: openSourcesSideTab,
    });

    if (activeSideTab === 'sources') {
      renderSidePanel();
    }
  }

  async function loadEpisodeStream(epObj, { preserveTime = null, isAutoFailover = false } = {}) {
    if (!epObj) return;
    const myLoadSeq = ++streamLoadSeq;
    clearTimeout(startupTimeoutTimer);
    startupTimeoutTimer = null;

    if (!isAutoFailover) {
      resetFailoverState(epObj.number);
      opSkippedThisEp = false;
      edAutoSkippedThisEp = false;
      clearTimeout(edSkipCountdownTimer);
      edSkipCountdownTimer = null;
      skipOpFloatingBtn?.classList.add('hidden');
    }

    await persistProgress(true);
    if (isDestroyed || myLoadSeq !== streamLoadSeq) return;

    currentEpisode = epObj;
    lastSavedSec = -1;
    pendingSeekTarget = null;
    pendingSeekDelta = 0;
    lastTimeLabel = '';

    const activeRouteName = currentRoutes[currentRouteIndex]?.name || '默认线路';
    failoverState.epNum = Number(epObj.number);
    failoverState.triedKeys.add(makeRouteKey(currentSourceId, currentCandidateId, activeRouteName));

    const epTitle = epObj.title || `第 ${epObj.number} 话`;
    app.setTopbarTitle(`${animeTitle} · ${epTitle}`);
    container.querySelector('#player-title-text').textContent = `${animeTitle} — ${epTitle}`;
    showLoading(
      isAutoFailover
        ? `自动容灾切换至「${currentSourceName} · ${activeRouteName}」…`
        : `正在从「${currentSourceName}」解析流地址…`
    );

    if (streamController) {
      streamController.destroy();
      streamController = null;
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
    lastAttemptResumeAt = resumeAt;

    try {
      let resolved = await api.resolveStream(currentSourceId, epObj.url);
      if (isDestroyed || myLoadSeq !== streamLoadSeq) return;

      // For JS-rendered Kazumi play pages, leverage native macOS WKWebView sniffer when available
      if (resolved?.needsWebviewSniff && resolved.playPageUrl) {
        if (typeof window.__ANIMER_SNIFF_STREAM__ === 'function') {
          showLoading(`正在通过 macOS 原生 WebView 嗅探视频流…`);
          const sniffedUrl = await window.__ANIMER_SNIFF_STREAM__(resolved.playPageUrl, resolved.headers || {});
          if (isDestroyed || myLoadSeq !== streamLoadSeq) return;
          if (!sniffedUrl) {
            throw new Error('原生 WebView 嗅探超时');
          }
          const reg = await api.registerProxyStream({
            url: sniffedUrl,
            headers: resolved.headers || {},
            type: /\.m3u8/i.test(sniffedUrl) ? 'hls' : 'auto',
          });
          if (isDestroyed || myLoadSeq !== streamLoadSeq) return;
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

      currentStream = resolved;

      const routeName = currentRoutes[currentRouteIndex]?.name || '默认线路';
      const metaEl = container.querySelector('#player-stream-meta');
      metaEl.innerHTML = `
        <span class="tag tag-ok">本地代理 · 预读加速</span>
        <span class="tag tag-blue">${resolved.type === 'hls' ? 'HLS .m3u8' : 'MP4 直链'}</span>
        <span>${escapeHtml(currentSourceName)} · ${escapeHtml(routeName)}</span>
        ${resolved.quality ? `<span class="tag">${escapeHtml(resolved.quality)}</span>` : ''}
        ${isAutoFailover ? `<span class="tag tag-gold">自动容灾切换</span>` : ''}
        <button type="button" class="tag tag-purple sr-status-pill ${srConfig.mode === 'off' ? 'hidden' : ''}" id="player-sr-pill" title="点击调整 GPU 实时超分辨率设置">超分</button>
        <button type="button" class="tag tag-teal audio-status-pill ${audioEngine?.isEnhancementRequested() ? '' : 'hidden'}" id="player-audio-pill" title="点击调整实时音质增强与均衡器">音质</button>
        <button type="button" class="tag dmk-status-pill" id="player-danmaku-pill" title="点击打开右侧弹幕面板与诊断">弹幕加载中…</button>
      `;
      metaEl.querySelector('#player-danmaku-pill')?.addEventListener('click', openDanmakuSideTab);
      metaEl.querySelector('#player-sr-pill')?.addEventListener('click', (e) => {
        e.stopPropagation();
        speedPopover.classList.add('hidden');
        dmkPopover.classList.add('hidden');
        audioPopover.classList.add('hidden');
        stopAudioSpectrumLoop();
        stage.classList.remove('controls-hidden');
        superResPopover.classList.remove('hidden');
      });
      metaEl.querySelector('#player-audio-pill')?.addEventListener('click', (e) => {
        e.stopPropagation();
        speedPopover.classList.add('hidden');
        dmkPopover.classList.add('hidden');
        superResPopover.classList.add('hidden');
        stage.classList.remove('controls-hidden');
        fitAudioPopoverHeight();
        audioPopover.classList.remove('hidden');
        requestAnimationFrame(() => audioTabsIndicator.sync(false));
        if (activeAudioTab === 'eq') startAudioSpectrumLoop();
      });
      updateDanmakuStatusPill();
      updateSuperResUI();
      updateAudioUI(audioEngine?.getDebugState());

      const attached = await attachMediaStream(video, {
        url: resolved.proxyPath,
        type: resolved.type,
        useCdnHlsFallback: settings.useCdnHlsFallback !== false,
        startPosition: resumeAt,
        preferMseForAudio: Boolean(audioEngine?.isEnhancementRequested()),
        onStatusChange: (kind, info) => {
          if (isDestroyed || myLoadSeq !== streamLoadSeq) return;
          if (kind === 'recovering') {
            showOsd(`网络波动，正在自动恢复播放 (${info.attempt}/${info.max})…`);
            scheduleBufferingOverlay(`网络波动，正在自动重连并恢复播放 (${info.attempt}/${info.max})…`);
          } else if (kind === 'engine-fallback' && info?.engine) {
            audioStatusState = audioEngine?.setStreamEngine(info.engine) || audioStatusState;
            updateAudioUI(audioStatusState);
          }
        },
      });
      if (isDestroyed || myLoadSeq !== streamLoadSeq) {
        attached.destroy();
        return;
      }
      streamController = attached;
      audioStatusState = audioEngine?.setStreamEngine(attached.engine) || audioStatusState;
      updateAudioUI(audioStatusState);

      // Startup watchdog: if metadata fails to arrive within 12s (dead CDN / hung socket), trigger failover
      startupTimeoutTimer = setTimeout(() => {
        if (isDestroyed || myLoadSeq !== streamLoadSeq) return;
        if (video.readyState < 1) {
          handleStreamFailure('视频流连接超时 (12s)', { myLoadSeq, preserveTime: resumeAt, epObj });
        }
      }, STARTUP_TIMEOUT_MS);

      const onMetaLoaded = () => {
        if (isDestroyed || myLoadSeq !== streamLoadSeq) return;
        clearTimeout(startupTimeoutTimer);
        startupTimeoutTimer = null;
        hideLoading();
        video.playbackRate = currentPlaybackRate;
        updateMediaSessionMetadata();
        updateMediaSessionPosition(true);
        if (resumeAt > 0.5 && (!video.duration || resumeAt < video.duration - 1)) {
          if (!attached.handledStartPosition) {
            video.currentTime = resumeAt;
          }
          if (isAutoFailover) {
            showToast(`原线路异常，已自动切换至「${currentSourceName} · ${routeName}」（进度保留在 ${formatTime(resumeAt)}）`, {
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
          showToast(`原线路异常，已自动切换至「${currentSourceName} · ${routeName}」`, { duration: 4200 });
        }
        updateTimeUI({ force: true });
        video.play().catch(() => {
          // Autoplay might be blocked without user gesture; controls stay visible
          stage.classList.remove('controls-hidden');
        });
      };

      video.addEventListener('loadedmetadata', onMetaLoaded, { once: true });

      // Update side panel & load danmaku asynchronously without blocking video startup
      renderSidePanel();
      if (!isAutoFailover) {
        loadDanmakuForCurrentEpisode();
      }
    } catch (err) {
      if (isDestroyed || myLoadSeq !== streamLoadSeq) return;
      await handleStreamFailure(err?.message || '流解析失败', { myLoadSeq, preserveTime: resumeAt, epObj });
    }
  }

  function playNextEpisode() {
    const eps = currentRoutes[currentRouteIndex]?.episodes || [];
    const idx = eps.findIndex((e) => Number(e.number) === Number(currentEpisode?.number));
    if (idx >= 0 && idx + 1 < eps.length) {
      loadEpisodeStream(eps[idx + 1]);
    } else {
      showToast('已经是最后一集了');
    }
  }

  function playPrevEpisode() {
    const eps = currentRoutes[currentRouteIndex]?.episodes || [];
    const idx = eps.findIndex((e) => Number(e.number) === Number(currentEpisode?.number));
    if (idx > 0) {
      loadEpisodeStream(eps[idx - 1]);
    } else {
      showToast('已经是第一集了');
    }
  }

  function renderSidePanel() {
    const eps = currentRoutes[currentRouteIndex]?.episodes || [];
    const tabChanged = activeSideTab !== lastRenderedSideTab;
    lastRenderedSideTab = activeSideTab;
    if (tabChanged) {
      replayAnimation(sideBody, 'side-panel-reveal');
    }

    if (activeSideTab === 'episodes') {
      sideBody.innerHTML = `
        <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:12px">
          <span style="font-size:12.5px;color:var(--text-secondary)">共 ${eps.length} 集</span>
          <label style="display:flex;align-items:center;gap:6px;font-size:12px;color:var(--text-secondary);cursor:pointer">
            <input type="checkbox" id="toggle-auto-next" ${autoPlayNext ? 'checked' : ''} /> 自动连播
          </label>
        </div>
        <div class="episode-grid" style="grid-template-columns:repeat(2, 1fr)">
          ${eps
            .map((ep, idx) => {
              const isCur = Number(ep.number) === Number(currentEpisode?.number);
              const prog = progressMap.get(Number(ep.number));
              const pct = prog && prog.duration_sec > 0 ? Math.min(100, Math.round((prog.position_sec / prog.duration_sec) * 100)) : 0;
              return `
                <button class="episode-btn ${isCur ? 'active' : ''}" data-side-ep="${idx}" title="${escapeHtml(ep.title)}">
                  <span class="episode-btn-title">${escapeHtml(ep.title)}</span>
                  <span class="episode-btn-sub">${isCur ? '正在播放' : prog ? formatTime(prog.position_sec) : `EP ${ep.number}`}</span>
                  ${pct > 0 ? `<span class="episode-btn-bar" style="width:${pct}%"></span>` : ''}
                </button>
              `;
            })
            .join('')}
        </div>
      `;

      sideBody.querySelector('#toggle-auto-next')?.addEventListener('change', (e) => {
        autoPlayNext = e.target.checked;
        api.updateSettings({ autoPlayNext }).catch(() => {});
      });

      sideBody.querySelectorAll('[data-side-ep]').forEach((btn) => {
        const ep = eps[Number(btn.getAttribute('data-side-ep'))];
        btn.addEventListener('click', () => {
          if (ep) loadEpisodeStream(ep);
        });
        if (ep && Number(ep.number) !== Number(currentEpisode?.number)) {
          const scheduleSidePrefetch = () => {
            clearTimeout(hoverPrefetchTimer);
            hoverPrefetchTimer = setTimeout(() => {
              if (!isDestroyed && currentSourceId && ep.url) {
                api.prefetchEpisodeStream(currentSourceId, ep.url, { prewarmHls: true });
              }
            }, 180);
          };
          btn.addEventListener('mouseenter', scheduleSidePrefetch);
          btn.addEventListener('mouseleave', () => clearTimeout(hoverPrefetchTimer));
        }
      });
      if (tabChanged) {
        applyStagger(sideBody, '.episode-btn', { stepMs: 12, maxItems: 14, className: 'stagger-row' });
      }
      return;
    }

    if (activeSideTab === 'sources') {
      const matches = session.allSourceMatches || [];
      sideBody.innerHTML = `
        <div class="failover-toggle-row">
          <label style="display:flex;align-items:center;gap:7px;font-size:12px;color:var(--text-primary);cursor:pointer">
            <input type="checkbox" id="toggle-auto-failover" ${autoFailoverEnabled ? 'checked' : ''} />
            <span>播放异常自动切线/换源</span>
          </label>
          <span class="tag ${autoFailoverEnabled ? 'tag-ok' : ''}" style="font-size:10.5px">${autoFailoverEnabled ? '容灾开启' : '手动'}</span>
        </div>

        ${
          currentBinding
            ? `<div class="smart-match-bar" style="padding:7px 10px;margin-bottom:12px;font-size:11.5px">
                 <span>已记住：<strong>${escapeHtml(currentBinding.source_name || currentBinding.source_id)}</strong></span>
                 <button type="button" class="btn btn-ghost btn-sm" id="player-clear-binding-btn" style="height:22px;padding:0 6px;font-size:11px">取消记忆</button>
               </div>`
            : ''
        }

        ${
          failoverState.log.length > 0
            ? `<div class="failover-log-box">
                 <div class="failover-log-title">本集已自动跳过 ${failoverState.log.length} 条异常线路</div>
                 ${failoverState.log
                   .slice(-4)
                   .map(
                     (item) =>
                       `<div class="failover-log-item">• ${escapeHtml(item.sourceName)} / ${escapeHtml(item.routeName)}：${escapeHtml(item.reason)}</div>`
                   )
                   .join('')}
               </div>`
            : ''
        }

        <div style="margin-bottom:16px">
          <div style="font-size:12px;color:var(--text-tertiary);margin-bottom:8px">当前源线路（切换保留秒数并记住选源）</div>
          <div style="display:flex;flex-direction:column;gap:6px">
            ${currentRoutes
              .map((r, idx) => {
                const rKey = makeRouteKey(currentSourceId, currentCandidateId, r.name);
                const failed = failoverState.failedKeys.has(rKey);
                return `
                  <button class="pill-tab ${idx === currentRouteIndex ? 'active' : ''}" data-switch-route="${idx}" style="justify-content:space-between;width:100%">
                    <span style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(r.name)}</span>
                    <span style="display:inline-flex;align-items:center;gap:5px;flex-shrink:0">
                      ${failed ? `<span class="tag tag-err" style="padding:1px 5px;font-size:10px">本次异常</span>` : ''}
                      <span style="opacity:0.7" class="tabular">${r.episodes.length} 集</span>
                    </span>
                  </button>`;
              })
              .join('')}
          </div>
        </div>

        <div style="margin-bottom:16px">
          <div style="font-size:12px;color:var(--text-tertiary);margin-bottom:8px">切换其他动漫源（按匹配度与优先级排序）</div>
          <div style="display:flex;flex-direction:column;gap:6px">
            ${
              matches.length === 0
                ? `<div style="font-size:12.5px;color:var(--text-tertiary)">暂无其他可用源</div>`
                : matches
                    .map((src, idx) => {
                      const pct = src.ok && src.items.length > 0 && typeof src.bestScore === 'number'
                        ? Math.round(src.bestScore * 100)
                        : null;
                      const scoreCls = pct !== null ? (pct >= 72 ? 'match-high' : pct >= 45 ? 'match-med' : 'match-low') : '';
                      return `
                        <button class="pill-tab ${src.sourceId === currentSourceId ? 'active' : ''}" data-switch-source="${idx}" ${!src.ok || src.items.length === 0 ? 'disabled' : ''} style="justify-content:space-between;width:100%">
                          <span style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(src.sourceName)}</span>
                          <span style="display:inline-flex;align-items:center;gap:5px;flex-shrink:0">
                            ${pct !== null ? `<span class="match-score-pill ${scoreCls} tabular">${pct}%</span>` : `<span style="opacity:0.7">${src.ok ? `${src.items.length} 条` : '不可用'}</span>`}
                          </span>
                        </button>`;
                    })
                    .join('')
            }
          </div>
        </div>

        ${
          currentStream?.note
            ? `<div class="banner banner-info" style="font-size:12px;padding:10px 12px;margin:0">${escapeHtml(currentStream.note)}</div>`
            : ''
        }
      `;

      sideBody.querySelector('#toggle-auto-failover')?.addEventListener('change', (e) => {
        autoFailoverEnabled = e.target.checked;
        api.updateSettings({ autoSourceFailover: autoFailoverEnabled }).catch(() => {});
        showToast(autoFailoverEnabled ? '已开启播放异常自动容灾切源' : '已关闭自动切源，异常时仅提示');
        renderSidePanel();
      });

      sideBody.querySelector('#player-clear-binding-btn')?.addEventListener('click', async () => {
        try {
          await api.deleteSourceBinding(animeId);
          currentBinding = null;
          session.binding = null;
          showToast('已取消本番选源记忆');
          renderSidePanel();
        } catch (err) {
          showToast(`操作失败：${err.message}`);
        }
      });

      sideBody.querySelectorAll('[data-switch-route]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const newIdx = Number(btn.getAttribute('data-switch-route'));
          if (newIdx === currentRouteIndex && !failoverState.failedKeys.has(makeRouteKey(currentSourceId, currentCandidateId, currentRoutes[newIdx]?.name))) {
            return;
          }
          const keepTime = video.currentTime || 0;
          currentRouteIndex = newIdx;
          session.routeIndex = newIdx;
          const nextRouteName = currentRoutes[newIdx]?.name || '';
          persistStickySourceBinding(currentSourceId, currentSourceName, currentCandidateId, currentCandidateTitle, nextRouteName);
          const newEps = currentRoutes[newIdx]?.episodes || [];
          const matchedEp = newEps.find((e) => Number(e.number) === Number(currentEpisode?.number)) || newEps[0];
          if (matchedEp) loadEpisodeStream(matchedEp, { preserveTime: keepTime, isAutoFailover: false });
        });
      });

      sideBody.querySelectorAll('[data-switch-source]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const src = matches[Number(btn.getAttribute('data-switch-source'))];
          if (!src || !src.items.length) return;
          if (src.sourceId === currentSourceId && currentStream) return;
          const keepTime = video.currentTime || 0;
          try {
            const cand = src.items[0];
            const routes = await ensureRoutesForCandidate(src.sourceId, cand);
            if (!routes.length) {
              showToast('该源未解析出线路');
              return;
            }
            currentSourceId = src.sourceId;
            currentSourceName = src.sourceName;
            currentCandidateId = String(cand.id || '');
            currentCandidateTitle = cand.title || '';
            currentRoutes = routes;
            currentRouteIndex = 0;
            session.sourceId = currentSourceId;
            session.sourceName = currentSourceName;
            session.candidateId = currentCandidateId;
            session.candidateTitle = currentCandidateTitle;
            session.routes = currentRoutes;
            session.routeIndex = 0;
            persistStickySourceBinding(currentSourceId, currentSourceName, currentCandidateId, currentCandidateTitle, routes[0]?.name || '');
            const matchedEp = routes[0].episodes.find((e) => Number(e.number) === Number(currentEpisode?.number)) || routes[0].episodes[0];
            if (matchedEp) loadEpisodeStream(matchedEp, { preserveTime: keepTime, isAutoFailover: false });
          } catch (err) {
            showToast(`切源失败：${err.message}`);
          }
        });
      });
      return;
    }

    // Danmaku tab (Kazumi-style full workflow + live diagnostics & 1-click canvas render test)
    const list = danmakuEngine ? danmakuEngine.getProcessedComments() : danmakuData.comments || [];
    const stats = danmakuEngine ? danmakuEngine.getStats() : { rawCount: list.length, shieldedCount: 0, sourceHiddenCount: 0, mergedRemovedCount: 0 };
    const dmkSource = danmakuData.source || 'none';
    const dmkBadgeClass =
      ['bilibili', 'animeko', 'tencent', 'iqiyi', 'gamer', 'dandanplay'].includes(dmkSource)
        ? 'tag-ok'
        : dmkSource === 'local-xml'
          ? 'tag-blue'
          : dmkSource === 'demo'
            ? 'tag-gold'
            : '';
    const dmkBadgeLabel =
      dmkSource === 'bilibili'
        ? 'B站公开弹幕'
        : dmkSource === 'animeko'
          ? 'Animeko 大陆公益库'
          : dmkSource === 'tencent'
            ? '腾讯视频'
            : dmkSource === 'iqiyi'
              ? '爱奇艺'
              : dmkSource === 'gamer'
                ? '巴哈姆特动画疯'
                : dmkSource === 'dandanplay'
                  ? '弹弹play 聚合'
                  : dmkSource === 'local-xml'
                    ? '本地 XML 弹幕'
                    : dmkSource === 'demo'
                      ? '演示弹幕模式'
                      : '未匹配到弹幕';

    const statsParts = [];
    if (stats.mergedRemovedCount > 0) statsParts.push(`合并 -${stats.mergedRemovedCount}`);
    if (stats.shieldedCount > 0) statsParts.push(`屏蔽 -${stats.shieldedCount}`);
    if (stats.sourceHiddenCount > 0) statsParts.push(`来源过滤 -${stats.sourceHiddenCount}`);

    const diagItems = Array.isArray(danmakuData.diagnostics) ? danmakuData.diagnostics : [];
    const showDiagBox = diagItems.length > 0 && (!danmakuData.matched || list.length === 0);

    sideBody.innerHTML = `
      <div style="display:flex;flex-direction:column;gap:10px;margin-bottom:14px">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:6px">
          <span class="tag ${dmkBadgeClass}">${dmkBadgeLabel}</span>
          <span style="font-size:12px;color:var(--text-tertiary)" class="tabular">${list.length} 条${statsParts.length ? ` · ${statsParts.join(' · ')}` : ''}</span>
        </div>

        <div style="display:flex;gap:6px">
          <button type="button" class="btn btn-sm" id="dmk-send-test-btn" style="flex:1" title="在画面上发射测试弹幕，立即验证 Canvas 渲染是否正常">发测试弹幕</button>
          <button type="button" class="btn btn-sm" id="dmk-rematch-btn" style="flex:1" title="重新从 B站 / Animeko / 腾讯 / 爱奇艺 / 巴哈自动匹配本集弹幕">重新匹配</button>
        </div>

        ${
          danmakuData.matched && (danmakuData.animeTitle || danmakuData.episodeTitle)
            ? `<div style="font-size:12px;color:var(--text-secondary);line-height:1.45;word-break:break-word">
                 ${escapeHtml(danmakuData.animeTitle || '')}${danmakuData.episodeTitle ? ` · ${escapeHtml(danmakuData.episodeTitle)}` : ''}
               </div>`
            : ''
        }

        ${
          danmakuData.seriesBinding
            ? `<div style="display:flex;align-items:center;justify-content:space-between;gap:6px;padding:6px 8px;border-radius:8px;background:rgba(10,132,255,0.1);border:1px solid rgba(10,132,255,0.28);font-size:11.5px">
                 <span style="color:var(--accent-text);overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="切集时自动沿用此弹幕源">
                   跨集固定：${escapeHtml(danmakuData.seriesBinding.anime_title || danmakuData.seriesBinding.remote_anime_id)}
                 </span>
                 <button type="button" class="btn btn-ghost btn-sm" id="dmk-clear-series-btn" style="height:22px;padding:0 6px;font-size:11px;flex-shrink:0">取消</button>
               </div>`
            : ''
        }

        ${
          showDiagBox
            ? `<div class="dmk-diag-list" id="dmk-diag-list">
                 <div style="font-size:11px;color:var(--text-tertiary);margin-bottom:2px">自动匹配诊断日志</div>
                 ${diagItems
                   .map(
                     (d) => `
                   <div class="dmk-diag-row">
                     <span class="${d.ok ? 'dmk-diag-ok' : 'dmk-diag-fail'}">${escapeHtml(d.label || d.provider)}</span>
                     <span style="text-align:right;word-break:break-word">${escapeHtml(d.detail || (d.ok ? `${d.count} 条` : '未命中'))}</span>
                   </div>`
                   )
                   .join('')}
               </div>`
            : !danmakuData.matched && dmkSource === 'none'
              ? `<div style="font-size:12px;color:var(--text-secondary);background:rgba(255,255,255,0.035);padding:8px 10px;border-radius:8px;line-height:1.5">
                   ${escapeHtml(danmakuData.error || '未自动匹配到弹幕库，可在下方搜番选集或粘贴 B站/bgm.tv/腾讯/爱奇艺链接直载。')}
                 </div>`
              : ''
        }

        <div>
          <form id="dmk-manual-search-form" style="display:flex;gap:6px">
            <input type="text" id="dmk-search-input" class="input" style="flex:1;height:30px;font-size:12px" value="${escapeHtml(animeTitle)}" placeholder="搜番选集（B站 / Animeko / 腾讯 / 爱奇艺）…" />
            <button type="submit" class="btn btn-sm">搜索</button>
          </form>
          ${
            danmakuSearchHistory.length > 0
              ? `<div class="dmk-chip-row" id="dmk-history-chips" style="margin-top:6px">
                   ${danmakuSearchHistory
                     .map(
                       (kw) => `
                       <span class="dmk-chip" data-dmk-hist="${escapeHtml(kw)}">
                         <span>${escapeHtml(kw)}</span>
                         <span class="dmk-chip-x" data-dmk-hist-del="${escapeHtml(kw)}" title="删除记录">×</span>
                       </span>`
                     )
                     .join('')}
                 </div>`
              : ''
          }
          <div id="dmk-search-results"></div>
        </div>

        <form id="dmk-bili-link-form" style="display:flex;gap:6px">
          <input type="text" id="dmk-bili-link-input" class="input" style="flex:1;height:30px;font-size:12px" placeholder="粘贴 B站 / bgm.tv / 腾讯 / 爱奇艺 / 巴哈链接…" />
          <button type="submit" class="btn btn-sm" id="dmk-bili-link-btn">直载</button>
        </form>

        <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;font-size:12px;color:var(--text-secondary)">
          <span>偏移 <strong class="tabular" id="dmk-offset-label">${dmkConfig.offsetSec > 0 ? '+' : ''}${dmkConfig.offsetSec.toFixed(1)}s</strong></span>
          <div style="display:flex;gap:3px">
            <button class="btn btn-sm" style="padding:0 6px" data-dmk-shift="-5">-5s</button>
            <button class="btn btn-sm" style="padding:0 6px" data-dmk-shift="-1">-1s</button>
            <button class="btn btn-sm" style="padding:0 6px" data-dmk-shift="0">0</button>
            <button class="btn btn-sm" style="padding:0 6px" data-dmk-shift="1">+1s</button>
            <button class="btn btn-sm" style="padding:0 6px" data-dmk-shift="5">+5s</button>
          </div>
        </div>

        <!-- Kazumi Keyword / Regex Shield Rules -->
        <div>
          <form id="dmk-shield-form" style="display:flex;gap:6px">
            <input type="text" id="dmk-shield-input" class="input" style="flex:1;height:30px;font-size:12px" placeholder="添加屏蔽词或 /正则/…" />
            <button type="submit" class="btn btn-sm">屏蔽</button>
          </form>
          ${
            dmkConfig.shieldRules.length > 0
              ? `<div class="dmk-chip-row" style="margin-top:6px">
                   ${dmkConfig.shieldRules
                     .slice(0, 12)
                     .map(
                       (r) => `
                       <span class="dmk-chip" title="点击 × 移除屏蔽规则">
                         <span>${escapeHtml(r)}</span>
                         <span class="dmk-chip-x" data-dmk-shield-del="${escapeHtml(r)}">×</span>
                       </span>`
                     )
                     .join('')}
                 </div>`
              : ''
          }
        </div>

        <label class="btn btn-sm" style="width:100%;cursor:pointer">
          导入本地 B站/弹弹 XML 弹幕文件
          <input type="file" id="dmk-xml-file-input" accept=".xml" style="display:none" />
        </label>
      </div>

      <div style="border-top:1px solid var(--border-hairline);padding-top:10px">
        <div style="font-size:11.5px;color:var(--text-tertiary);margin-bottom:6px">弹幕列表（点击跳转 · 悬停可一键屏蔽）</div>
        <div style="display:flex;flex-direction:column;gap:2px">
          ${
            list.length === 0
              ? `<div style="font-size:12px;color:var(--text-tertiary);padding:8px 0">暂无弹幕，试试上方搜索或粘贴 B站/bgm.tv/腾讯/爱奇艺链接</div>`
              : list
                  .slice(0, 180)
                  .map(
                    (c) => `
              <div class="danmaku-list-item" data-jump-sec="${c.time}">
                <span class="danmaku-list-time">${formatTime(c.time)}</span>
                <span class="danmaku-list-text">${escapeHtml(c.text)}${c.count > 1 ? `<span class="dmk-list-badge">×${c.count}</span>` : ''}</span>
                <button type="button" class="dmk-list-shield-btn" data-quick-shield="${escapeHtml(c.text)}" title="屏蔽该弹幕文本">屏</button>
              </div>`
                  )
                  .join('')
          }
        </div>
      </div>
    `;

    sideBody.querySelector('#dmk-send-test-btn')?.addEventListener('click', () => {
      if (!dmkConfig.enabled) {
        dmkConfig.enabled = true;
        danmakuEngine?.updateConfig({ enabled: true });
        ctrlDmkToggle.classList.add('active');
        api.updateSettings({ danmakuEnabled: true }).catch(() => {});
        updateDanmakuStatusPill();
      }
      danmakuEngine?.resize();
      danmakuEngine?.sendLocal('Animer 弹幕画布渲染正常 ✓', { mode: 'top', color: '#3b9eff' });
      danmakuEngine?.sendLocal('Animer 滚动弹幕测试 23333', { mode: 'scroll', color: '#ffffff' });
      showToast('已发射测试弹幕到视频画布上（顶部固定 + 滚动）');
    });

    sideBody.querySelector('#dmk-rematch-btn')?.addEventListener('click', async () => {
      showToast('正在重新匹配弹幕库…');
      await loadDanmakuForCurrentEpisode();
    });

    sideBody.querySelector('#dmk-clear-series-btn')?.addEventListener('click', async () => {
      try {
        await api.clearDanmakuSeriesBinding(animeId);
        showToast('已取消跨集固定，正在重新自动匹配弹幕…');
        await loadDanmakuForCurrentEpisode();
      } catch (err) {
        showToast(`重置失败：${err.message}`);
      }
    });

    sideBody.querySelectorAll('[data-jump-sec]').forEach((row) => {
      row.addEventListener('click', (e) => {
        if (e.target.closest('[data-quick-shield]')) return;
        const sec = Number(row.getAttribute('data-jump-sec') || 0);
        if (Number.isFinite(sec)) {
          video.currentTime = sec;
          updateTimeUI();
        }
      });
    });

    sideBody.querySelectorAll('[data-quick-shield]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const txt = btn.getAttribute('data-quick-shield') || '';
        if (addShieldRule(txt)) {
          showToast(`已屏蔽：「${txt.slice(0, 20)}」`);
        }
      });
    });

    sideBody.querySelector('#dmk-shield-form')?.addEventListener('submit', (e) => {
      e.preventDefault();
      const input = sideBody.querySelector('#dmk-shield-input');
      const val = input.value.trim();
      if (!val) return;
      if (addShieldRule(val)) {
        showToast(`已添加屏蔽规则：${val}`);
      }
    });

    sideBody.querySelectorAll('[data-dmk-shield-del]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        removeShieldRule(btn.getAttribute('data-dmk-shield-del'));
      });
    });

    sideBody.querySelectorAll('[data-dmk-shift]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const delta = Number(btn.getAttribute('data-dmk-shift'));
        dmkConfig.offsetSec = delta === 0 ? 0 : Number((dmkConfig.offsetSec + delta).toFixed(1));
        danmakuEngine?.updateConfig({ offsetSec: dmkConfig.offsetSec });
        const lbl = sideBody.querySelector('#dmk-offset-label');
        if (lbl) lbl.textContent = `${dmkConfig.offsetSec > 0 ? '+' : ''}${dmkConfig.offsetSec.toFixed(1)}s`;
      });
    });

    sideBody.querySelector('#dmk-xml-file-input')?.addEventListener('change', async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      try {
        const xmlText = await file.text();
        const parsed = await api.parseXmlDanmaku(xmlText);
        danmakuData = { ...danmakuData, matched: false, source: 'local-xml', count: parsed.count, comments: parsed.comments };
        danmakuEngine?.setComments(parsed.comments);
        syncDanmakuTabCount();
        showToast(`已导入本地 XML 弹幕 ${parsed.count} 条`);
        renderSidePanel();
      } catch (err) {
        showToast(`XML 弹幕解析失败：${err.message}`);
      }
    });

    sideBody.querySelector('#dmk-bili-link-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const inputEl = sideBody.querySelector('#dmk-bili-link-input');
      const submitBtn = sideBody.querySelector('#dmk-bili-link-btn');
      const raw = inputEl.value.trim();
      if (!raw) return;
      submitBtn.disabled = true;
      submitBtn.textContent = '加载中…';
      try {
        const loaded = await api.loadDanmakuFromBilibili(raw, currentEpisode?.number || 1);
        const loadedProvider = loaded.provider || loaded.source || 'bilibili';
        const loadedEpId = loaded.episodeId || loaded.cid || loaded.vid || loaded.tvid || loaded.sn;
        const loadedRemoteAnimeId = loaded.remoteAnimeId || loaded.seasonId || undefined;
        let seriesBinding = danmakuData.seriesBinding || null;
        if (animeId && currentEpisode && loadedEpId) {
          const bindRes = await api
            .bindDanmaku({
              animeId,
              episodeNumber: currentEpisode.number,
              dandanEpisodeId: loadedEpId,
              episodeKey: String(loadedEpId),
              provider: loadedProvider,
              remoteAnimeId: loadedRemoteAnimeId,
              animeTitle: loaded.animeTitle,
              episodeTitle: loaded.episodeTitle,
              offsetSec: dmkConfig.offsetSec,
            })
            .catch(() => null);
          if (bindRes?.seriesBinding) seriesBinding = bindRes.seriesBinding;
        }
        danmakuData = {
          matched: true,
          source: loadedProvider,
          episodeId: loadedEpId,
          animeTitle: loaded.animeTitle,
          episodeTitle: loaded.episodeTitle,
          count: loaded.count,
          comments: loaded.comments,
          seriesBinding,
          diagnostics: [],
        };
        danmakuEngine?.setComments(loaded.comments || []);
        syncDanmakuTabCount();
        const label = getDanmakuSourceShortLabel(loadedProvider) || '直链';
        showToast(
          loadedRemoteAnimeId
            ? `已直载 ${label}弹幕 ${loaded.count} 条并跨集固定本季`
            : `已直载 ${label}弹幕 ${loaded.count} 条并记住该集绑定`
        );
        renderSidePanel();
      } catch (err) {
        showToast(`直载弹幕失败：${err.message}`, { duration: 4500 });
        submitBtn.disabled = false;
        submitBtn.textContent = '直载';
      }
    });

    // Helper for Kazumi 2-step search (Anime/Season list -> expandable Episode picker + sticky series bind)
    const runManualDanmakuSearch = async (keyword) => {
      const q = String(keyword || '').trim();
      const box = sideBody.querySelector('#dmk-search-results');
      if (!q || !box) return;
      addDanmakuSearchHistory(q);
      box.style.marginTop = '6px';
      box.innerHTML = `<div style="font-size:12px;color:var(--text-tertiary)">正在查询 B站 / Animeko / 腾讯 / 爱奇艺 弹幕库…</div>`;
      try {
        const res = await api.searchDanmaku(q, '');
        const seasons = res.animes || [];
        if (seasons.length === 0) {
          const errHint = res.errors?.length ? `（${escapeHtml(res.errors.join('；'))}）` : '';
          box.innerHTML = `<div style="font-size:12px;color:var(--text-tertiary)">未搜索到匹配弹幕库${errHint}</div>`;
          return;
        }
        box.innerHTML = seasons
          .slice(0, 10)
          .map(
            (s, idx) => {
              const pTagCls =
                s.provider === 'bilibili' || s.provider === 'tencent'
                  ? 'tag-blue'
                  : s.provider === 'gamer'
                    ? 'tag-gold'
                    : 'tag-ok';
              const pTagTxt =
                s.provider === 'bilibili'
                  ? 'B站'
                  : s.provider === 'animeko'
                    ? 'Animeko'
                    : s.provider === 'tencent'
                      ? '腾讯'
                      : s.provider === 'iqiyi'
                        ? '爱奇艺'
                        : s.provider === 'gamer'
                          ? '巴哈'
                          : '弹弹';
              return `
            <div class="dmk-season-card" data-season-idx="${idx}">
              <button type="button" class="dmk-season-head" data-season-toggle="${idx}">
                <span class="tag ${pTagCls}" style="font-size:10px;padding:1px 5px;flex-shrink:0">${pTagTxt}</span>
                <span style="flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(s.animeTitle)}</span>
                <span style="font-size:11px;color:var(--text-tertiary);flex-shrink:0" class="tabular">${(s.episodes || []).length} 集 ▾</span>
              </button>
              <div class="dmk-season-eps ${idx === 0 ? '' : 'hidden'}" data-season-eps="${idx}"></div>
            </div>`;
            }
          )
          .join('');

        const renderSeasonEpisodes = async (idx) => {
          const season = seasons[idx];
          const epBox = box.querySelector(`[data-season-eps="${idx}"]`);
          if (!season || !epBox) return;
          let eps = season.episodes || [];
          // If provider returned minimal episodes, fetch full episode catalog via /api/danmaku/anime/:id
          if (eps.length <= 1 && season.animeId) {
            epBox.innerHTML = `<div style="font-size:11.5px;color:var(--text-tertiary)">加载完整分集目录…</div>`;
            try {
              const full = await api.getDanmakuAnimeEpisodes(season.animeId, season.provider || 'dandanplay');
              if (full?.episodes?.length) eps = full.episodes;
            } catch {
              // keep existing eps
            }
          }
          const curEpNum = Number(currentEpisode?.number || 1);
          epBox.innerHTML = eps
            .slice(0, 48)
            .map((ep, epIdx) => {
              const epNum = Number(ep.number || epIdx + 1);
              const isMatch = epNum === curEpNum;
              const rawTargetId = ep.episodeId || ep.cid || ep.vid || ep.tvid || ep.sn || '';
              return `
                <button type="button" class="pill-tab ${isMatch ? 'active' : ''}" style="width:100%;justify-content:flex-start;font-size:11.5px;padding:4px 8px;text-align:left"
                  data-bind-dmk="${escapeHtml(String(rawTargetId))}"
                  data-bind-provider="${escapeHtml(ep.provider || season.provider || 'dandanplay')}"
                  data-bind-anime-id="${escapeHtml(String(season.animeId || season.seasonId || ''))}"
                  data-bind-anime="${escapeHtml(season.animeTitle)}"
                  data-bind-ep="${escapeHtml(ep.episodeTitle)}"
                  data-bind-ep-num="${epNum}">
                  <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(ep.episodeTitle)}</span>
                </button>`;
            })
            .join('');

          epBox.querySelectorAll('[data-bind-dmk]').forEach((b) => {
            b.addEventListener('click', async () => {
              const rawEpId = String(b.getAttribute('data-bind-dmk') || '').trim();
              const provider = b.getAttribute('data-bind-provider') || 'dandanplay';
              const epId =
                /^\d+$/.test(rawEpId) && ['bilibili', 'animeko', 'gamer', 'dandanplay'].includes(provider)
                  ? Number(rawEpId)
                  : rawEpId;
              const remoteAnimeId = b.getAttribute('data-bind-anime-id') || '';
              const aTitle = b.getAttribute('data-bind-anime');
              const eTitle = b.getAttribute('data-bind-ep');
              const chosenEpNum = Number(b.getAttribute('data-bind-ep-num') || curEpNum);
              const episodeOffset = chosenEpNum - curEpNum;
              try {
                const loaded = await api.getDanmakuComments(epId, provider);
                const bindRes = await api.bindDanmaku({
                  animeId,
                  episodeNumber: curEpNum,
                  dandanEpisodeId: epId,
                  episodeKey: rawEpId,
                  provider,
                  remoteAnimeId: remoteAnimeId || undefined,
                  episodeOffset,
                  animeTitle: aTitle,
                  episodeTitle: eTitle,
                  offsetSec: dmkConfig.offsetSec,
                });
                danmakuData = {
                  matched: true,
                  source: provider,
                  episodeId: epId,
                  animeTitle: aTitle,
                  episodeTitle: eTitle,
                  count: loaded.count,
                  comments: loaded.comments,
                  seriesBinding: bindRes?.seriesBinding || danmakuData.seriesBinding || null,
                };
                danmakuEngine?.setComments(loaded.comments);
                syncDanmakuTabCount();
                showToast(`已绑定并跨集固定「${aTitle}」(${loaded.count} 条)`);
                renderSidePanel();
              } catch (err) {
                showToast(`弹幕加载失败：${err.message}`);
              }
            });
          });
        };

        // Expand first matched season automatically
        await renderSeasonEpisodes(0);

        box.querySelectorAll('[data-season-toggle]').forEach((btn) => {
          btn.addEventListener('click', async () => {
            const idx = Number(btn.getAttribute('data-season-toggle'));
            const epBox = box.querySelector(`[data-season-eps="${idx}"]`);
            if (!epBox) return;
            const willOpen = epBox.classList.contains('hidden');
            epBox.classList.toggle('hidden', !willOpen);
            if (willOpen && !epBox.innerHTML.trim()) {
              await renderSeasonEpisodes(idx);
            }
          });
        });
      } catch (err) {
        box.innerHTML = `<div style="font-size:12px;color:#ff6961">${escapeHtml(err.message)}</div>`;
      }
    };

    sideBody.querySelector('#dmk-manual-search-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const q = sideBody.querySelector('#dmk-search-input').value.trim();
      await runManualDanmakuSearch(q);
    });

    sideBody.querySelectorAll('[data-dmk-hist]').forEach((chip) => {
      chip.addEventListener('click', (e) => {
        const del = e.target.closest('[data-dmk-hist-del]');
        if (del) {
          e.stopPropagation();
          const kw = del.getAttribute('data-dmk-hist-del');
          danmakuSearchHistory = danmakuSearchHistory.filter((x) => x !== kw);
          api.updateSettings({ danmakuSearchHistory }).catch(() => {});
          renderSidePanel();
          return;
        }
        const kw = chip.getAttribute('data-dmk-hist');
        const input = sideBody.querySelector('#dmk-search-input');
        if (input) input.value = kw;
        runManualDanmakuSearch(kw);
      });
    });
  }

  // ---- Wire Controls & Video Events ----
  video.volume = initialVolume;
  video.muted = initialMuted;
  video.playbackRate = currentPlaybackRate;
  updateMediaSessionMetadata();

  if (typeof navigator !== 'undefined' && 'mediaSession' in navigator) {
    const bindMsAction = (name, fn) => {
      try {
        navigator.mediaSession.setActionHandler(name, fn);
      } catch {
        // unsupported action in this WebKit/Chromium version
      }
    };
    bindMsAction('play', () => video.play().catch(() => {}));
    bindMsAction('pause', () => video.pause());
    bindMsAction('previoustrack', () => playPrevEpisode());
    bindMsAction('nexttrack', () => playNextEpisode());
    bindMsAction('seekbackward', (d) => seekBy(-(d?.seekOffset || 10)));
    bindMsAction('seekforward', (d) => seekBy(d?.seekOffset || 10));
    bindMsAction('seekto', (d) => {
      if (Number.isFinite(d?.seekTime) && Number.isFinite(video.duration) && video.duration > 0) {
        video.currentTime = Math.max(0, Math.min(video.duration - 0.1, d.seekTime));
        updateTimeUI({ force: true });
        updateMediaSessionPosition(true);
        scheduleDebouncedProgressPersist();
      }
    });
  }

  video.addEventListener('play', () => {
    ctrlPlay.innerHTML = icon('pause');
    if (typeof navigator !== 'undefined' && 'mediaSession' in navigator) {
      try {
        navigator.mediaSession.playbackState = 'playing';
      } catch {
        // ignore
      }
    }
    updateMediaSessionPosition(true);
    resetControlsHideTimer();
  });
  video.addEventListener('pause', () => {
    hideLoading();
    ctrlPlay.innerHTML = icon('play');
    if (typeof navigator !== 'undefined' && 'mediaSession' in navigator) {
      try {
        navigator.mediaSession.playbackState = 'paused';
      } catch {
        // ignore
      }
    }
    stage.classList.remove('controls-hidden');
    updateTimeUI({ force: true });
    persistProgress(true);
  });
  video.addEventListener('enterpictureinpicture', () => {
    ctrlPip?.classList.add('active');
    showOsd('已进入画中画');
  });
  video.addEventListener('leavepictureinpicture', () => {
    ctrlPip?.classList.remove('active');
    showOsd('已退出画中画');
  });
  video.addEventListener('webkitpresentationmodechanged', () => {
    const inPip = video.webkitPresentationMode === 'picture-in-picture';
    ctrlPip?.classList.toggle('active', inPip);
    showOsd(inPip ? '已进入画中画' : '已退出画中画');
  });
  video.addEventListener('timeupdate', () => updateTimeUI());
  video.addEventListener('progress', () => updateTimeUI());
  video.addEventListener('waiting', () => scheduleBufferingOverlay('正在缓冲视频流…'));
  video.addEventListener('playing', () => {
    clearTimeout(startupTimeoutTimer);
    startupTimeoutTimer = null;
    hideLoading();
  });
  video.addEventListener('canplay', () => {
    clearTimeout(startupTimeoutTimer);
    startupTimeoutTimer = null;
    hideLoading();
  });
  video.addEventListener('ended', () => {
    persistProgress(true);
    maybeAutoTrackFavoriteStatus(getProgressPayload(), { isEnded: true });
    if (autoPlayNext) {
      const hasNext = Boolean(getNextEpisodeObj());
      if (hasNext) {
        showToast('本集播放完毕，即将自动播放下一集…', { duration: 2200 });
        setTimeout(() => {
          if (!isDestroyed) playNextEpisode();
        }, 1500);
      }
    }
  });
  video.addEventListener('animer-hls-error', (e) => {
    handleStreamFailure(e.detail || '播放异常', {
      myLoadSeq: streamLoadSeq,
      preserveTime: video.currentTime || 0,
      epObj: currentEpisode,
    });
  });
  video.addEventListener('click', togglePlay);
  video.addEventListener('dblclick', toggleFullscreen);

  stage.addEventListener('mousemove', resetControlsHideTimer);
  stage.addEventListener('mouseleave', () => {
    if (!video.paused && !isScrubbing) stage.classList.add('controls-hidden');
  });

  ctrlPlay.addEventListener('click', togglePlay);
  const ctrlNextBtn = container.querySelector('#ctrl-next');
  ctrlNextBtn.addEventListener('click', playNextEpisode);
  ctrlNextBtn.addEventListener('mouseenter', () => {
    clearTimeout(hoverPrefetchTimer);
    hoverPrefetchTimer = setTimeout(() => {
      const nextEp = getNextEpisodeObj();
      if (!isDestroyed && currentSourceId && nextEp?.url) {
        api.prefetchEpisodeStream(currentSourceId, nextEp.url, { prewarmHls: true });
      }
    }, 180);
  });
  ctrlNextBtn.addEventListener('mouseleave', () => clearTimeout(hoverPrefetchTimer));
  const triggerSkipOp = () => {
    opSkippedThisEp = true;
    skipOpFloatingBtn?.classList.add('hidden');
    seekBy(skipOpSeconds);
  };
  container.querySelector('#ctrl-skip-op').addEventListener('click', triggerSkipOp);
  skipOpFloatingBtn?.addEventListener('click', triggerSkipOp);
  ctrlPip?.addEventListener('click', togglePictureInPicture);
  container.querySelector('#ctrl-theater').addEventListener('click', toggleTheater);
  container.querySelector('#ctrl-fullscreen').addEventListener('click', toggleFullscreen);
  ctrlDmkToggle.addEventListener('click', toggleDanmaku);

  // GPU-composited scrubber with smooth pointer-capture dragging
  const calcScrubRatio = (clientX) => {
    const rect = scrubberWrap.getBoundingClientRect();
    return Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
  };
  const updateHoverTip = (ratio) => {
    if (!Number.isFinite(video.duration) || !video.duration) return;
    scrubberTip.style.left = `${ratio * 100}%`;
    scrubberTip.textContent = formatTime(ratio * video.duration);
  };
  scrubberWrap.addEventListener('pointermove', (e) => {
    if (!Number.isFinite(video.duration) || !video.duration) return;
    const ratio = calcScrubRatio(e.clientX);
    updateHoverTip(ratio);
    if (isScrubbing) {
      scrubRatio = ratio;
      renderScrubberRatio(ratio, ratio * video.duration, video.duration);
    }
  });
  scrubberWrap.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || !Number.isFinite(video.duration) || !video.duration) return;
    e.preventDefault();
    isScrubbing = true;
    scrubRatio = calcScrubRatio(e.clientX);
    scrubberWrap.classList.add('dragging');
    try {
      scrubberWrap.setPointerCapture(e.pointerId);
    } catch {
      // ignore if capture unavailable
    }
    updateHoverTip(scrubRatio);
    renderScrubberRatio(scrubRatio, scrubRatio * video.duration, video.duration);
  });
  const finishScrub = (e, commit = true) => {
    if (!isScrubbing) return;
    isScrubbing = false;
    scrubberWrap.classList.remove('dragging');
    try {
      if (e && scrubberWrap.hasPointerCapture(e.pointerId)) {
        scrubberWrap.releasePointerCapture(e.pointerId);
      }
    } catch {
      // ignore
    }
    if (commit && Number.isFinite(video.duration) && video.duration > 0) {
      const target = scrubRatio * video.duration;
      video.currentTime = target;
      updateTimeUI({ force: true });
      scheduleDebouncedProgressPersist();
    }
    resetControlsHideTimer();
  };
  scrubberWrap.addEventListener('pointerup', (e) => finishScrub(e, true));
  scrubberWrap.addEventListener('pointercancel', (e) => finishScrub(e, false));

  // Volume (persisted across sessions)
  ctrlMute.addEventListener('click', () => {
    video.muted = !video.muted;
    ctrlMute.innerHTML = video.muted || video.volume === 0 ? icon('mute') : icon('volume');
    showOsd(video.muted ? '已静音' : `音量 ${Math.round(video.volume * 100)}%`);
    persistVolumeState(true);
  });
  ctrlVolume.addEventListener('input', () => {
    video.muted = false;
    video.volume = Number(ctrlVolume.value);
    ctrlMute.innerHTML = video.volume === 0 ? icon('mute') : icon('volume');
    persistVolumeState(false);
  });
  ctrlVolume.addEventListener('change', () => {
    persistVolumeState(true);
  });

  // Popovers (Super-Resolution, Audio DSP, Speed & Danmaku Settings)
  ctrlSuperResBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    speedPopover.classList.add('hidden');
    dmkPopover.classList.add('hidden');
    audioPopover.classList.add('hidden');
    stopAudioSpectrumLoop();
    superResPopover.classList.toggle('hidden');
    if (!superResPopover.classList.contains('hidden')) {
      updateSuperResUI(superResEngine?.getDebugState());
    }
  });

  ctrlAudioBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    speedPopover.classList.add('hidden');
    dmkPopover.classList.add('hidden');
    superResPopover.classList.add('hidden');
    const willOpen = audioPopover.classList.contains('hidden');
    if (willOpen) fitAudioPopoverHeight();
    audioPopover.classList.toggle('hidden', !willOpen);
    if (willOpen) {
      updateAudioUI(audioEngine?.getDebugState());
      requestAnimationFrame(() => audioTabsIndicator.sync(false));
      if (activeAudioTab === 'eq') startAudioSpectrumLoop();
    } else {
      stopAudioSpectrumLoop();
    }
  });

  audioPopover.querySelectorAll('[data-audio-pop-tab]').forEach((tabBtn) => {
    tabBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const target = tabBtn.getAttribute('data-audio-pop-tab');
      activeAudioTab = target;
      audioPopover.querySelectorAll('[data-audio-pop-tab]').forEach((b) => b.classList.toggle('active', b === tabBtn));
      audioTabsIndicator.sync(true);
      audioPopover.querySelector('#audio-pop-pane-presets')?.classList.toggle('hidden', target !== 'presets');
      audioPopover.querySelector('#audio-pop-pane-eq')?.classList.toggle('hidden', target !== 'eq');
      fitAudioPopoverHeight();
      if (target === 'eq') startAudioSpectrumLoop();
      else stopAudioSpectrumLoop();
    });
  });

  audioPopover.querySelectorAll('[data-audio-mode]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      setAudioPreset(btn.getAttribute('data-audio-mode'));
    });
  });

  audioAbBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    if (!audioEngine?.isEnhancementRequested()) return;
    const nextBypass = !audioEngine.getDebugState().abBypass;
    audioStatusState = audioEngine.setAbBypass(nextBypass);
    updateAudioUI(audioStatusState);
    showOsd(nextBypass ? 'A/B 对比：当前为原声直出' : `A/B 对比：已切回 ${AUDIO_PRESET_MAP[audioConfig.mode]?.label || '增强'}`);
  });

  container.querySelector('#audio-norm-toggle')?.addEventListener('change', (e) => {
    audioConfig.loudnessNorm = e.target.checked;
    audioStatusState = audioEngine?.setConfig({ loudnessNorm: audioConfig.loudnessNorm }) || audioStatusState;
    updateAudioUI(audioStatusState);
    persistAudioSettings();
    maybeReloadForWebkitAudio();
  });

  const bindAudioRange = (id, key, labelId, fmt) => {
    const input = container.querySelector(`#${id}`);
    const label = container.querySelector(`#${labelId}`);
    if (!input || !label) return;
    input.addEventListener('input', () => {
      const val = Number(input.value);
      audioConfig[key] = val;
      label.textContent = fmt(val);
      audioStatusState = audioEngine?.setConfig({ [key]: val }) || audioStatusState;
      updateAudioUI(audioStatusState);
    });
    input.addEventListener('change', () => {
      persistAudioSettings();
      maybeReloadForWebkitAudio();
    });
  };
  bindAudioRange('audio-boost', 'boost', 'audio-val-boost', (v) => `${Math.round(v * 100)}%`);
  bindAudioRange('audio-clarity', 'clarity', 'audio-val-clarity', (v) => `${Math.round(v * 100)}%`);
  bindAudioRange('audio-spatial', 'spatial', 'audio-val-spatial', (v) => `${Math.round(v * 100)}%`);

  audioPopover.querySelectorAll('[data-audio-eq-idx]').forEach((input) => {
    const idx = Number(input.getAttribute('data-audio-eq-idx'));
    const lbl = container.querySelector(`#audio-eq-val-${idx}`);
    input.addEventListener('input', () => {
      const val = Number(Number(input.value).toFixed(1));
      audioConfig.eqGains[idx] = val;
      audioConfig.eqCustomized = true;
      if (lbl) lbl.textContent = `${val >= 0 ? '+' : ''}${val.toFixed(1)} dB`;
      const customTag = container.querySelector('#audio-eq-custom-tag');
      if (customTag) {
        customTag.classList.add('tag-gold');
        customTag.textContent = '已微调曲线';
      }
      audioStatusState = audioEngine?.setConfig({ eqGains: [...audioConfig.eqGains] }) || audioStatusState;
      updateAudioUI(audioStatusState);
    });
    input.addEventListener('change', () => {
      persistAudioSettings();
      maybeReloadForWebkitAudio();
    });
  });

  container.querySelector('#audio-eq-reset-btn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    const preset = AUDIO_PRESET_MAP[audioConfig.mode] || AUDIO_PRESETS[0];
    audioConfig.eqGains = [...preset.eq];
    audioConfig.clarity = preset.clarity;
    audioConfig.spatial = preset.spatial;
    audioConfig.eqCustomized = false;
    audioStatusState = audioEngine?.setConfig({
      eqGains: [...audioConfig.eqGains],
      clarity: audioConfig.clarity,
      spatial: audioConfig.spatial,
    }) || audioStatusState;
    syncAudioControlsFromConfig();
    updateAudioUI(audioStatusState);
    persistAudioSettings();
    showOsd(`已恢复「${preset.label}」预设曲线`);
  });

  superResPopover.querySelectorAll('[data-sr-mode]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const targetMode = btn.getAttribute('data-sr-mode');
      setSuperResMode(targetMode);
    });
  });

  const bindSrRange = (id, key, labelId, settingName) => {
    const input = container.querySelector(`#${id}`);
    const label = container.querySelector(`#${labelId}`);
    if (!input || !label) return;
    input.addEventListener('input', () => {
      const val = Number(input.value);
      srConfig[key] = val;
      label.textContent = `${Math.round(val * 100)}%`;
      superResEngine?.setConfig({ [key]: val });
    });
    input.addEventListener('change', () => {
      api.updateSettings({ [settingName]: srConfig[key] }).catch(() => {});
    });
  };
  bindSrRange('sr-strength', 'strength', 'sr-val-strength', 'superResStrength');
  bindSrRange('sr-denoise', 'denoise', 'sr-val-denoise', 'superResDenoise');

  container.querySelector('#sr-vivid-toggle')?.addEventListener('change', (e) => {
    srConfig.vivid = e.target.checked;
    superResEngine?.setConfig({ vivid: srConfig.vivid });
    api.updateSettings({ superResVivid: srConfig.vivid }).catch(() => {});
  });

  srCompareToggle?.addEventListener('change', (e) => {
    srCompareEnabled = e.target.checked;
    if (srCompareEnabled && srConfig.mode === 'off') {
      // Auto-enable balanced Anime4K when user turns on comparison from off state
      setSuperResMode('anime4k-fast', { persist: true, showOsdMsg: false });
    }
    superResEngine?.setCompareSplit(srCompareEnabled ? srCompareRatio : null);
    syncCompareOverlayGeometry();
    showOsd(srCompareEnabled ? '已开启原画 / 超分分屏对比（可左右拖动）' : '已关闭分屏对比');
  });

  // Draggable Before/After Split-Screen Compare Divider
  let isDraggingCompare = false;
  const updateCompareFromClientX = (clientX) => {
    const overlayRect = srCompareOverlay.getBoundingClientRect();
    if (!overlayRect.width) return;
    srCompareRatio = Math.max(0.05, Math.min(0.95, (clientX - overlayRect.left) / overlayRect.width));
    srCompareDivider.style.left = `${srCompareRatio * 100}%`;
    superResEngine?.setCompareSplit(srCompareRatio);
  };
  srCompareDivider.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    isDraggingCompare = true;
    srCompareDivider.classList.add('dragging');
    try {
      srCompareDivider.setPointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    updateCompareFromClientX(e.clientX);
  });
  srCompareDivider.addEventListener('pointermove', (e) => {
    if (!isDraggingCompare) return;
    e.stopPropagation();
    updateCompareFromClientX(e.clientX);
  });
  const endCompareDrag = (e) => {
    if (!isDraggingCompare) return;
    e.stopPropagation();
    isDraggingCompare = false;
    srCompareDivider.classList.remove('dragging');
    try {
      if (srCompareDivider.hasPointerCapture(e.pointerId)) {
        srCompareDivider.releasePointerCapture(e.pointerId);
      }
    } catch {
      // ignore
    }
  };
  srCompareDivider.addEventListener('pointerup', endCompareDrag);
  srCompareDivider.addEventListener('pointercancel', endCompareDrag);
  srCompareDivider.addEventListener('click', (e) => e.stopPropagation());
  srCompareDivider.addEventListener('dblclick', (e) => e.stopPropagation());

  ctrlSpeedBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    dmkPopover.classList.add('hidden');
    superResPopover.classList.add('hidden');
    audioPopover.classList.add('hidden');
    stopAudioSpectrumLoop();
    speedPopover.classList.toggle('hidden');
  });
  speedPopover.querySelectorAll('.speed-option').forEach((btn) => {
    btn.addEventListener('click', () => {
      setSpeed(Number(btn.getAttribute('data-speed')));
      speedPopover.classList.add('hidden');
    });
  });

  ctrlDmkSettings.addEventListener('click', (e) => {
    e.stopPropagation();
    speedPopover.classList.add('hidden');
    superResPopover.classList.add('hidden');
    audioPopover.classList.add('hidden');
    stopAudioSpectrumLoop();
    dmkPopover.classList.toggle('hidden');
    if (!dmkPopover.classList.contains('hidden')) {
      requestAnimationFrame(() => dmkPopoverTabsIndicator.sync(false));
    }
  });

  // Popover tab switch (外观与速度 / 过滤与来源)
  dmkPopover.querySelectorAll('[data-dmk-pop-tab]').forEach((tabBtn) => {
    tabBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const target = tabBtn.getAttribute('data-dmk-pop-tab');
      dmkPopover.querySelectorAll('[data-dmk-pop-tab]').forEach((b) => b.classList.toggle('active', b === tabBtn));
      dmkPopoverTabsIndicator.sync(true);
      dmkPopover.querySelector('#dmk-pop-pane-appearance')?.classList.toggle('hidden', target !== 'appearance');
      dmkPopover.querySelector('#dmk-pop-pane-filter')?.classList.toggle('hidden', target !== 'filter');
    });
  });

  const bindDmkRange = (id, key, labelId, fmt, settingName = null) => {
    const input = container.querySelector(`#${id}`);
    const label = container.querySelector(`#${labelId}`);
    if (!input || !label) return;
    input.addEventListener('input', () => {
      const val = Number(input.value);
      dmkConfig[key] = val;
      label.textContent = fmt(val);
      danmakuEngine?.updateConfig({ [key]: val });
    });
    input.addEventListener('change', () => {
      const settingKey = settingName || `danmaku${key.charAt(0).toUpperCase()}${key.slice(1)}`;
      api.updateSettings({ [settingKey]: dmkConfig[key] }).catch(() => {});
    });
  };
  bindDmkRange('dmk-opacity', 'opacity', 'dmk-val-opacity', (v) => `${Math.round(v * 100)}%`);
  bindDmkRange('dmk-size', 'fontSize', 'dmk-val-size', (v) => `${v}px`);
  bindDmkRange('dmk-weight', 'fontWeight', 'dmk-val-weight', (v) => String(v));
  bindDmkRange('dmk-stroke', 'strokeWidth', 'dmk-val-stroke', (v) => `${v.toFixed(1)}px`);
  bindDmkRange('dmk-lineheight', 'lineHeight', 'dmk-val-lineheight', (v) => `${v.toFixed(1)}×`);
  bindDmkRange('dmk-duration', 'duration', 'dmk-val-duration', (v) => `${v.toFixed(0)}s`);
  bindDmkRange('dmk-area', 'area', 'dmk-val-area', (v) => `${Math.round(v * 100)}%`);

  const bindDmkCheck = (id, key, settingName, refreshList = false) => {
    const el = container.querySelector(`#${id}`);
    if (!el) return;
    el.addEventListener('change', (e) => {
      dmkConfig[key] = e.target.checked;
      danmakuEngine?.updateConfig({ [key]: dmkConfig[key] });
      api.updateSettings({ [settingName]: dmkConfig[key] }).catch(() => {});
      if (refreshList) {
        syncDanmakuTabCount();
        if (activeSideTab === 'danmaku') renderSidePanel();
      }
    });
  };
  bindDmkCheck('dmk-safe-area', 'safeArea', 'danmakuSafeArea');
  bindDmkCheck('dmk-massive-mode', 'massiveMode', 'danmakuMassiveMode');
  bindDmkCheck('dmk-follow-speed', 'followSpeed', 'danmakuFollowSpeed');
  bindDmkCheck('dmk-disable-color', 'disableColor', 'danmakuDisableColor');
  bindDmkCheck('dmk-auto-scale', 'autoScaleFont', 'danmakuAutoScaleFont');
  bindDmkCheck('dmk-merge', 'merge', 'danmakuMerge', true);
  bindDmkCheck('dmk-hide-scroll', 'hideScroll', 'danmakuHideScroll');
  bindDmkCheck('dmk-hide-top', 'hideTop', 'danmakuHideTop');
  bindDmkCheck('dmk-hide-bottom', 'hideBottom', 'danmakuHideBottom');

  // Kazumi sub-source filter pills (BiliBili / Gamer / DanDan / Other)
  dmkPopover.querySelectorAll('[data-dmk-src]').forEach((chip) => {
    chip.addEventListener('click', (e) => {
      e.stopPropagation();
      const key = chip.getAttribute('data-dmk-src');
      dmkConfig[key] = !dmkConfig[key];
      chip.classList.toggle('active', dmkConfig[key]);
      danmakuEngine?.updateConfig({ [key]: dmkConfig[key] });
      const settingKey = `danmaku${key.charAt(0).toUpperCase()}${key.slice(1)}`;
      api.updateSettings({ [settingKey]: dmkConfig[key] }).catch(() => {});
      syncDanmakuTabCount();
      if (activeSideTab === 'danmaku') renderSidePanel();
    });
  });

  dmkPopover.querySelector('#dmk-open-shield-panel')?.addEventListener('click', () => {
    dmkPopover.classList.add('hidden');
    activeSideTab = 'danmaku';
    container.querySelectorAll('#player-side-tabs .side-tab-btn').forEach((b) => {
      b.classList.toggle('active', b.getAttribute('data-side') === 'danmaku');
    });
    sideTabsIndicator.sync(true);
    renderSidePanel();
    setTimeout(() => sideBody.querySelector('#dmk-shield-input')?.focus(), 40);
  });

  const onDocClick = (e) => {
    if (!e.target.closest('.popover-anchor')) {
      speedPopover.classList.add('hidden');
      dmkPopover.classList.add('hidden');
      superResPopover.classList.add('hidden');
      audioPopover.classList.add('hidden');
      stopAudioSpectrumLoop();
    }
  };
  document.addEventListener('click', onDocClick);

  // Side panel tab switching
  container.querySelectorAll('#player-side-tabs .side-tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      activeSideTab = btn.getAttribute('data-side');
      container.querySelectorAll('#player-side-tabs .side-tab-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      sideTabsIndicator.sync(true);
      renderSidePanel();
    });
  });

  // External Player Launcher (IINA / mpv)
  async function launchExternal(playerId) {
    if (!currentStream) {
      showToast('请等待视频流解析完成');
      return;
    }
    video.pause();
    await persistProgress(true);
    try {
      const res = await api.launchExternalPlayer({
        player: playerId,
        proxyUrl: currentStream.proxyUrl,
        rawUrl: currentStream.rawUrl,
        headers: currentStream.headers,
        title: `${animeTitle} - ${currentEpisode?.title || `EP ${currentEpisode?.number || 1}`}`,
        startSec: Math.floor(video.currentTime || 0),
        superResMode: settings.superResExternalSync !== false ? srConfig.mode : 'off',
        audioConfig: settings.audioExternalSync !== false ? { ...audioConfig } : false,
      });
      if (res.ok) {
        showToast(res.message);
      } else {
        showToast(`${res.message}（安装命令：${res.installHint}）`, {
          duration: 5500,
          actionLabel: '复制流地址',
          onAction: () => {
            navigator.clipboard?.writeText(res.playUrl || currentStream.proxyUrl).catch(() => {});
            showToast('已复制本地代理流地址');
          },
        });
      }
    } catch (err) {
      showToast(`调用外置播放器失败：${err.message}`);
    }
  }

  container.querySelector('#launch-iina-btn').addEventListener('click', () => launchExternal('iina'));
  container.querySelector('#launch-mpv-btn').addEventListener('click', () => launchExternal('mpv'));
  container.querySelector('#copy-proxy-url-btn').addEventListener('click', () => {
    if (!currentStream?.proxyUrl) return;
    navigator.clipboard?.writeText(currentStream.proxyUrl).then(
      () => showToast('已复制本地流媒体代理地址，可直接粘贴到 IINA / mpv'),
      () => showToast(currentStream.proxyUrl, { duration: 5000 })
    );
  });
  container.querySelector('#player-fav-btn')?.addEventListener('click', async () => {
    try {
      if (playerFavRecord) {
        const prev = playerFavRecord;
        await api.deleteFavorite(animeId);
        playerFavRecord = null;
        syncPlayerFavButton();
        showToast(`已将「${animeTitle}」移出追番列表`, {
          duration: 4200,
          actionLabel: '撤销',
          onAction: async () => {
            try {
              const res = await api.upsertFavorite(buildFavoritePayload(prev.status || 'watching'));
              if (!isDestroyed && res.item) {
                playerFavRecord = res.item;
                syncPlayerFavButton();
              }
            } catch {
              // ignore
            }
          },
        });
      } else {
        const res = await api.upsertFavorite(buildFavoritePayload('watching'));
        playerFavRecord = res.item || buildFavoritePayload('watching');
        syncPlayerFavButton();
        showToast(`已将「${animeTitle}」加入「在看」`);
      }
    } catch (err) {
      showToast(`追番操作失败：${err.message}`);
    }
  });
  container.querySelector('#player-back-detail-btn').addEventListener('click', () => {
    app.navigate('detail', { id: animeId });
  });

  // ---- Comprehensive Player Keyboard Shortcuts ----
  const onKeyDown = (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const tag = document.activeElement?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    if (!document.getElementById('modal-root')?.classList.contains('hidden')) return;

    switch (e.key) {
      case ' ':
      case 'k':
      case 'K':
        e.preventDefault();
        togglePlay();
        break;
      case 'ArrowLeft':
        e.preventDefault();
        seekBy(e.shiftKey ? -30 : -5);
        break;
      case 'ArrowRight':
        e.preventDefault();
        seekBy(e.shiftKey ? 30 : 5);
        break;
      case 'j':
      case 'J':
        e.preventDefault();
        seekBy(-10);
        break;
      case 'l':
      case 'L':
        e.preventDefault();
        seekBy(10);
        break;
      case 's':
      case 'S':
        e.preventDefault();
        triggerSkipOp();
        break;
      case 'ArrowUp':
        e.preventDefault();
        video.muted = false;
        video.volume = Math.min(1, Number((video.volume + 0.05).toFixed(2)));
        ctrlVolume.value = String(video.volume);
        ctrlMute.innerHTML = icon('volume');
        showOsd(`音量 ${Math.round(video.volume * 100)}%`);
        persistVolumeState(false);
        break;
      case 'ArrowDown':
        e.preventDefault();
        video.volume = Math.max(0, Number((video.volume - 0.05).toFixed(2)));
        ctrlVolume.value = String(video.volume);
        ctrlMute.innerHTML = video.volume === 0 ? icon('mute') : icon('volume');
        showOsd(`音量 ${Math.round(video.volume * 100)}%`);
        persistVolumeState(false);
        break;
      case 'm':
      case 'M':
        e.preventDefault();
        ctrlMute.click();
        break;
      case 'f':
      case 'F':
        e.preventDefault();
        toggleFullscreen();
        break;
      case 'i':
      case 'I':
        e.preventDefault();
        togglePictureInPicture();
        break;
      case 'w':
      case 'W':
      case 't':
      case 'T':
        e.preventDefault();
        toggleTheater();
        break;
      case 'd':
      case 'D':
        e.preventDefault();
        toggleDanmaku();
        break;
      case 'u':
      case 'U': {
        e.preventDefault();
        const order = SUPER_RES_MODES.map((m) => m.id);
        const nextMode = order[(order.indexOf(srConfig.mode) + 1) % order.length];
        setSuperResMode(nextMode);
        break;
      }
      case 'a':
      case 'A': {
        e.preventDefault();
        const order = AUDIO_PRESETS.map((p) => p.id);
        const nextMode = order[(order.indexOf(audioConfig.mode) + 1) % order.length];
        setAudioPreset(nextMode);
        break;
      }
      case 'n':
      case 'N':
        e.preventDefault();
        playNextEpisode();
        break;
      case 'p':
      case 'P':
        e.preventDefault();
        playPrevEpisode();
        break;
      case '[':
      case '<': {
        e.preventDefault();
        const idx = SPEED_OPTIONS.indexOf(video.playbackRate);
        setSpeed(SPEED_OPTIONS[Math.max(0, (idx < 0 ? 2 : idx) - 1)]);
        break;
      }
      case ']':
      case '>': {
        e.preventDefault();
        const idx = SPEED_OPTIONS.indexOf(video.playbackRate);
        setSpeed(SPEED_OPTIONS[Math.min(SPEED_OPTIONS.length - 1, (idx < 0 ? 2 : idx) + 1)]);
        break;
      }
      case '\\':
        e.preventDefault();
        setSpeed(1.0);
        break;
      case '?':
        e.preventDefault();
        openShortcutsModal();
        break;
      default:
        if (/^[0-9]$/.test(e.key) && Number.isFinite(video.duration) && video.duration > 0) {
          e.preventDefault();
          const target = (Number(e.key) / 10) * video.duration;
          video.currentTime = target;
          showOsd(`跳转至 ${e.key}0% (${formatTime(target)})`);
          persistProgress(true);
        }
    }
  };

  const onFullscreenChange = () => {
    setTimeout(() => {
      danmakuEngine?.resize();
      superResEngine?.syncCanvasSize();
      if (superResEngine?.isActive()) superResEngine.renderFrame(true);
      syncCompareOverlayGeometry();
    }, 60);
  };

  const stageResizeObserver =
    typeof ResizeObserver === 'function'
      ? new ResizeObserver(() => {
          if (!isDestroyed && !audioPopover.classList.contains('hidden')) {
            fitAudioPopoverHeight();
          }
        })
      : null;
  stageResizeObserver?.observe(stage);

  document.addEventListener('keydown', onKeyDown);
  document.addEventListener('fullscreenchange', onFullscreenChange);
  document.addEventListener('webkitfullscreenchange', onFullscreenChange);
  window.addEventListener('pagehide', persistProgressBeacon);

  saveTimer = setInterval(() => {
    if (!video.paused) persistProgress(false);
  }, 5000);

  // Kick off initial episode stream
  if (currentEpisode) {
    loadEpisodeStream(currentEpisode);
  } else {
    hideLoading();
    renderSidePanel();
    showToast('当前未找到可播放剧集，请在右侧切换动漫源');
  }

  // Teardown returned to router when user navigates away
  return () => {
    isDestroyed = true;
    clearInterval(saveTimer);
    clearTimeout(hideControlsTimer);
    clearTimeout(osdTimer);
    clearTimeout(waitingOverlayTimer);
    clearTimeout(startupTimeoutTimer);
    clearTimeout(seekCommitTimer);
    clearTimeout(seekPersistTimer);
    clearTimeout(hoverPrefetchTimer);
    clearTimeout(edSkipCountdownTimer);
    clearTimeout(volumePersistTimer);
    persistProgressBeacon();
    if (document.pictureInPictureElement === video) {
      document.exitPictureInPicture().catch(() => {});
    }
    if (typeof navigator !== 'undefined' && 'mediaSession' in navigator) {
      try {
        navigator.mediaSession.metadata = null;
        navigator.mediaSession.playbackState = 'none';
        for (const act of ['play', 'pause', 'previoustrack', 'nexttrack', 'seekbackward', 'seekforward', 'seekto']) {
          navigator.mediaSession.setActionHandler(act, null);
        }
      } catch {
        // ignore
      }
    }
    document.removeEventListener('keydown', onKeyDown);
    document.removeEventListener('fullscreenchange', onFullscreenChange);
    document.removeEventListener('webkitfullscreenchange', onFullscreenChange);
    document.removeEventListener('click', onDocClick);
    window.removeEventListener('pagehide', persistProgressBeacon);
    stopAudioSpectrumLoop();
    stageResizeObserver?.disconnect();
    sideTabsIndicator.destroy();
    dmkPopoverTabsIndicator.destroy();
    audioTabsIndicator.destroy();
    danmakuEngine?.destroy();
    if (window.__ANIMER_DANMAKU_ENGINE__ === danmakuEngine) {
      delete window.__ANIMER_DANMAKU_ENGINE__;
    }
    superResEngine?.destroy();
    if (window.__ANIMER_SUPERRES_ENGINE__ === superResEngine) {
      delete window.__ANIMER_SUPERRES_ENGINE__;
    }
    audioEngine?.destroy();
    if (window.__ANIMER_AUDIO_ENGINE__ === audioEngine) {
      delete window.__ANIMER_AUDIO_ENGINE__;
    }
    streamController?.destroy();
  };
}
