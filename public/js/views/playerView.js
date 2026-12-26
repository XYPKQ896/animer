import { api, escapeHtml, formatTime } from '../api.js';
import { icon } from '../components/icons.js';
import { openShortcutsModal } from '../components/modals.js';
import { showToast } from '../components/toast.js';
import { DanmakuEngine } from '../player/danmakuEngine.js';
import { attachMediaStream } from '../player/hlsEngine.js';

const SPEED_OPTIONS = [0.5, 0.75, 1.0, 1.25, 1.5, 1.75, 2.0];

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

  // Resolve full context (either carried from DetailView or hydrated cleanly on resume/deep-link)
  let session = app.state.activePlaySession;
  if (!session || String(session.anime?.id) !== animeId) {
    try {
      const anime = await api.getSubject(animeId);
      const displayTitle = anime.titleCn || anime.title || `番剧 #${animeId}`;
      const srcRes = await api.searchSources(displayTitle);
      const matches = srcRes.results || [];

      let chosenSrc =
        matches.find((m) => m.sourceId === preferredSourceId && m.items.length > 0) ||
        matches.find((m) => m.ok && m.items.length > 0) ||
        matches[0];

      let routes = [];
      if (chosenSrc && chosenSrc.items.length > 0) {
        const cand = chosenSrc.items[0];
        if (Array.isArray(cand.routes) && cand.routes.length > 0) {
          routes = cand.routes;
        } else {
          const det = await api.getSourceDetail(chosenSrc.sourceId, cand.id);
          routes = det.routes || [];
        }
      }

      let routeIdx = 0;
      if (preferredRouteName && routes.length > 0) {
        const foundIdx = routes.findIndex((r) => r.name === preferredRouteName);
        if (foundIdx >= 0) routeIdx = foundIdx;
      }

      const eps = routes[routeIdx]?.episodes || [];
      const chosenEp = eps.find((e) => Number(e.number) === initialEpNum) || eps[0] || null;

      session = {
        anime,
        sourceId: chosenSrc?.sourceId || '',
        sourceName: chosenSrc?.sourceName || '',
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

  const [{ settings }, extPlayersInfo, animeHistoryRes] = await Promise.all([
    api.getSettings(),
    api.getExternalPlayers().catch(() => ({ players: { iina: { installed: false }, mpv: { installed: false } } })),
    api.getAnimeHistory(animeId).catch(() => ({ items: [] })),
  ]);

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
  let currentRoutes = session.routes || [];
  let currentRouteIndex = session.routeIndex || 0;
  let currentEpisode = session.episode;
  let currentStream = null;
  let streamController = null;
  let danmakuEngine = null;
  let danmakuData = { comments: [], matched: false, mode: 'empty', animeTitle: '', episodeTitle: '', offsetSec: 0 };
  let activeSideTab = 'episodes';
  let theaterMode = false;
  let autoPlayNext = settings.autoPlayNext !== false;
  let skipOpSeconds = Number(settings.skipOpSeconds || 85);
  let hideControlsTimer = null;
  let osdTimer = null;
  let lastSavedSec = -1;
  let saveTimer = null;
  let isDestroyed = false;

  const dmkConfig = {
    enabled: settings.danmakuEnabled !== false,
    opacity: Number(settings.danmakuOpacity ?? 0.85),
    fontSize: Number(settings.danmakuFontSize ?? 22),
    speed: Number(settings.danmakuSpeed ?? 1.0),
    area: Number(settings.danmakuArea ?? 0.75),
    hideTop: Boolean(settings.danmakuHideTop),
    hideBottom: Boolean(settings.danmakuHideBottom),
    offsetSec: 0,
  };

  container.innerHTML = `
    <div class="player-layout" id="player-layout">
      <div class="player-primary">
        <!-- Video Cinema Stage -->
        <div class="video-stage" id="video-stage">
          <video id="animer-video" playsinline preload="metadata"></video>
          <canvas id="danmaku-canvas" class="danmaku-canvas"></canvas>

          <div class="video-overlay-status" id="video-loading-overlay">
            <div class="spinner"></div>
            <div id="video-loading-text">正在解析视频流并建立本地代理…</div>
          </div>

          <div class="video-osd" id="video-osd"></div>

          <!-- Custom macOS Frosted Controls -->
          <div class="player-controls" id="player-controls">
            <div class="scrubber-wrap" id="scrubber-wrap">
              <div class="scrubber-hover-tip" id="scrubber-hover-tip">00:00</div>
              <div class="scrubber-track">
                <div class="scrubber-buffered" id="scrubber-buffered" style="width:0%"></div>
                <div class="scrubber-played" id="scrubber-played" style="width:0%"></div>
                <div class="scrubber-thumb" id="scrubber-thumb" style="left:0%"></div>
              </div>
            </div>

            <div class="controls-row">
              <div class="controls-left">
                <button class="ctrl-btn" id="ctrl-play" title="播放 / 暂停 (Space)">${icon('play')}</button>
                <button class="ctrl-btn" id="ctrl-next" title="下一集 (N)">${icon('next')}</button>
                <span class="time-readout" id="time-readout">00:00 / 00:00</span>

                <div class="volume-group">
                  <button class="ctrl-btn" id="ctrl-mute" title="静音 (M)">${icon('volume')}</button>
                  <input type="range" id="ctrl-volume" class="range-slider volume-slider" min="0" max="1" step="0.02" value="0.9" aria-label="音量" />
                </div>
              </div>

              <div class="controls-right">
                <button class="ctrl-btn ${dmkConfig.enabled ? 'active' : ''}" id="ctrl-danmaku-toggle" title="开关弹幕 (D)">
                  ${icon('danmaku')} <span>弹</span>
                </button>

                <div class="popover-anchor">
                  <button class="ctrl-btn" id="ctrl-danmaku-settings" title="弹幕显示设置">${icon('sliders')}</button>
                  <div class="player-popover hidden" id="danmaku-popover">
                    <div class="dmk-setting-row">
                      <div class="dmk-setting-label"><span>不透明度</span><span class="tabular" id="dmk-val-opacity">${Math.round(dmkConfig.opacity * 100)}%</span></div>
                      <input type="range" id="dmk-opacity" class="range-slider" min="0.2" max="1" step="0.05" value="${dmkConfig.opacity}" />
                    </div>
                    <div class="dmk-setting-row">
                      <div class="dmk-setting-label"><span>字号大小</span><span class="tabular" id="dmk-val-size">${dmkConfig.fontSize}px</span></div>
                      <input type="range" id="dmk-size" class="range-slider" min="16" max="32" step="1" value="${dmkConfig.fontSize}" />
                    </div>
                    <div class="dmk-setting-row">
                      <div class="dmk-setting-label"><span>滚动速度</span><span class="tabular" id="dmk-val-speed">${dmkConfig.speed.toFixed(1)}×</span></div>
                      <input type="range" id="dmk-speed" class="range-slider" min="0.6" max="1.6" step="0.1" value="${dmkConfig.speed}" />
                    </div>
                    <div class="dmk-setting-row">
                      <div class="dmk-setting-label"><span>显示区域</span><span class="tabular" id="dmk-val-area">${Math.round(dmkConfig.area * 100)}%</span></div>
                      <input type="range" id="dmk-area" class="range-slider" min="0.25" max="1" step="0.25" value="${dmkConfig.area}" />
                    </div>
                    <div class="dmk-setting-row" style="flex-direction:row;justify-content:space-between;align-items:center;margin-top:6px">
                      <label style="font-size:12px;color:var(--text-secondary);display:flex;align-items:center;gap:6px;cursor:pointer">
                        <input type="checkbox" id="dmk-hide-top" ${dmkConfig.hideTop ? 'checked' : ''} /> 屏蔽顶部
                      </label>
                      <label style="font-size:12px;color:var(--text-secondary);display:flex;align-items:center;gap:6px;cursor:pointer">
                        <input type="checkbox" id="dmk-hide-bottom" ${dmkConfig.hideBottom ? 'checked' : ''} /> 屏蔽底部
                      </label>
                    </div>
                  </div>
                </div>

                <div class="popover-anchor">
                  <button class="ctrl-btn tabular" id="ctrl-speed-btn" title="播放倍速 ([ / ])">1.0×</button>
                  <div class="player-popover speed-popover hidden" id="speed-popover">
                    ${SPEED_OPTIONS.map(
                      (sp) =>
                        `<button class="speed-option ${sp === 1 ? 'active' : ''}" data-speed="${sp}">${sp.toFixed(sp % 1 === 0 ? 1 : 2)}×</button>`
                    ).join('')}
                  </div>
                </div>

                <button class="ctrl-btn" id="ctrl-skip-op" title="跳过片头 +${skipOpSeconds}s (S)">+OP</button>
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
  const canvas = container.querySelector('#danmaku-canvas');
  const loadingOverlay = container.querySelector('#video-loading-overlay');
  const loadingText = container.querySelector('#video-loading-text');
  const osdEl = container.querySelector('#video-osd');
  const scrubberWrap = container.querySelector('#scrubber-wrap');
  const scrubberPlayed = container.querySelector('#scrubber-played');
  const scrubberBuffered = container.querySelector('#scrubber-buffered');
  const scrubberThumb = container.querySelector('#scrubber-thumb');
  const scrubberTip = container.querySelector('#scrubber-hover-tip');
  const timeReadout = container.querySelector('#time-readout');
  const ctrlPlay = container.querySelector('#ctrl-play');
  const ctrlMute = container.querySelector('#ctrl-mute');
  const ctrlVolume = container.querySelector('#ctrl-volume');
  const ctrlSpeedBtn = container.querySelector('#ctrl-speed-btn');
  const speedPopover = container.querySelector('#speed-popover');
  const ctrlDmkToggle = container.querySelector('#ctrl-danmaku-toggle');
  const ctrlDmkSettings = container.querySelector('#ctrl-danmaku-settings');
  const dmkPopover = container.querySelector('#danmaku-popover');
  const sideBody = container.querySelector('#side-panel-body');

  danmakuEngine = new DanmakuEngine(canvas, video, dmkConfig);

  function showOsd(text) {
    osdEl.textContent = text;
    osdEl.classList.add('visible');
    clearTimeout(osdTimer);
    osdTimer = setTimeout(() => osdEl.classList.remove('visible'), 1100);
  }

  function showLoading(msg) {
    loadingText.textContent = msg;
    loadingOverlay.classList.remove('hidden');
  }

  function hideLoading() {
    loadingOverlay.classList.add('hidden');
  }

  function resetControlsHideTimer() {
    stage.classList.remove('controls-hidden');
    clearTimeout(hideControlsTimer);
    if (!video.paused) {
      hideControlsTimer = setTimeout(() => {
        if (!video.paused && speedPopover.classList.contains('hidden') && dmkPopover.classList.contains('hidden')) {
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
  }

  function persistProgressBeacon() {
    const payload = getProgressPayload();
    if (payload && payload.position_sec > 0.5) {
      api.saveProgressBeacon(payload);
    }
  }

  function updateTimeUI() {
    const cur = Number.isFinite(video.currentTime) ? video.currentTime : 0;
    const dur = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
    timeReadout.textContent = `${formatTime(cur)} / ${formatTime(dur)}`;
    const pct = dur > 0 ? Math.min(100, (cur / dur) * 100) : 0;
    scrubberPlayed.style.width = `${pct}%`;
    scrubberThumb.style.left = `${pct}%`;

    if (dur > 0 && video.buffered.length > 0) {
      const bufEnd = video.buffered.end(video.buffered.length - 1);
      scrubberBuffered.style.width = `${Math.min(100, (bufEnd / dur) * 100)}%`;
    }
  }

  function setSpeed(rate) {
    const clamped = Math.max(0.5, Math.min(2.0, Number(rate)));
    video.playbackRate = clamped;
    ctrlSpeedBtn.textContent = `${clamped.toFixed(clamped % 1 === 0 ? 1 : 2)}×`;
    speedPopover.querySelectorAll('.speed-option').forEach((btn) => {
      btn.classList.toggle('active', Number(btn.getAttribute('data-speed')) === clamped);
    });
    showOsd(`倍速 ${clamped}×`);
  }

  function togglePlay() {
    if (video.paused) {
      video.play().catch(() => {});
    } else {
      video.pause();
    }
  }

  function seekBy(deltaSec) {
    if (!Number.isFinite(video.duration)) return;
    const target = Math.max(0, Math.min(video.duration - 0.1, (video.currentTime || 0) + deltaSec));
    video.currentTime = target;
    updateTimeUI();
    showOsd(`${deltaSec > 0 ? '快进' : '快退'} ${Math.abs(deltaSec)} 秒 (${formatTime(target)})`);
    persistProgress(true);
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

  function toggleDanmaku() {
    dmkConfig.enabled = !dmkConfig.enabled;
    danmakuEngine?.updateConfig({ enabled: dmkConfig.enabled });
    ctrlDmkToggle.classList.toggle('active', dmkConfig.enabled);
    api.updateSettings({ danmakuEnabled: dmkConfig.enabled }).catch(() => {});
    showOsd(dmkConfig.enabled ? '弹幕已开启' : '弹幕已关闭');
  }

  async function loadDanmakuForCurrentEpisode() {
    if (!currentEpisode) return;
    const targetEpNum = Number(currentEpisode.number);
    const isDemoSource = currentSourceId === 'animer-builtin-demo';
    const tabBtn = container.querySelector('#side-tab-danmaku');
    if (tabBtn) tabBtn.textContent = '弹幕 (…)';

    try {
      const res = await api.matchDanmaku({
        animeId,
        title: anime.title,
        titleCn: anime.titleCn,
        episode: targetEpNum,
        demo: isDemoSource,
      });
      if (isDestroyed || Number(currentEpisode?.number) !== targetEpNum) return;
      danmakuData = res;
      dmkConfig.offsetSec = Number(res.offsetSec || 0);
      danmakuEngine?.updateConfig({ offsetSec: dmkConfig.offsetSec });
      danmakuEngine?.setComments(res.comments || []);
      if (tabBtn) tabBtn.textContent = `弹幕 (${res.count || 0})`;
      if (activeSideTab === 'danmaku') renderSidePanel();
    } catch {
      if (isDestroyed || Number(currentEpisode?.number) !== targetEpNum) return;
      if (tabBtn) tabBtn.textContent = '弹幕 (0)';
      // keep playback uninterrupted even if danmaku fails
    }
  }

  async function loadEpisodeStream(epObj, { preserveTime = null } = {}) {
    if (!epObj) return;
    await persistProgress(true);

    currentEpisode = epObj;
    lastSavedSec = -1;

    const epTitle = epObj.title || `第 ${epObj.number} 话`;
    app.setTopbarTitle(`${animeTitle} · ${epTitle}`);
    container.querySelector('#player-title-text').textContent = `${animeTitle} — ${epTitle}`;
    showLoading(`正在从「${currentSourceName}」解析流地址…`);

    if (streamController) {
      streamController.destroy();
      streamController = null;
    }

    try {
      let resolved = await api.resolveStream(currentSourceId, epObj.url);
      if (isDestroyed) return;

      // For JS-rendered Kazumi play pages, leverage native macOS WKWebView sniffer when available
      if (resolved?.needsWebviewSniff && resolved.playPageUrl) {
        if (typeof window.__ANIMER_SNIFF_STREAM__ === 'function') {
          showLoading(`正在通过 macOS 原生 WebView 嗅探视频流…`);
          const sniffedUrl = await window.__ANIMER_SNIFF_STREAM__(resolved.playPageUrl, resolved.headers || {});
          if (isDestroyed) return;
          if (!sniffedUrl) {
            throw new Error('原生 WebView 嗅探超时，未能捕获 .m3u8 / .mp4 地址，建议切换线路或其他动漫源');
          }
          const reg = await api.registerProxyStream({
            url: sniffedUrl,
            headers: resolved.headers || {},
            type: /\.m3u8/i.test(sniffedUrl) ? 'hls' : 'auto',
          });
          resolved = {
            ...resolved,
            needsWebviewSniff: false,
            rawUrl: sniffedUrl,
            proxyPath: reg.proxyPath,
            proxyUrl: reg.proxyUrl,
            type: reg.isHls ? 'hls' : 'mp4',
            quality: 'WebView 自动嗅探',
          };
        } else {
          throw new Error('该 Kazumi 播放页为动态 JS 渲染，请使用原生 Animer.app 客户端自动嗅探，或在右侧切换其他线路/源');
        }
      }

      currentStream = resolved;

      const routeName = currentRoutes[currentRouteIndex]?.name || '默认线路';
      const metaEl = container.querySelector('#player-stream-meta');
      metaEl.innerHTML = `
        <span class="tag tag-ok">本地代理已接管</span>
        <span class="tag tag-blue">${resolved.type === 'hls' ? 'HLS .m3u8' : 'MP4 直链'}</span>
        <span>${escapeHtml(currentSourceName)} · ${escapeHtml(routeName)}</span>
        ${resolved.quality ? `<span class="tag">${escapeHtml(resolved.quality)}</span>` : ''}
      `;

      // Determine exact resume position (preserveTime when switching source/route, else saved DB progress)
      const savedEntry = progressMap.get(Number(epObj.number));
      let resumeAt = 0;
      if (preserveTime !== null && preserveTime > 1) {
        resumeAt = preserveTime;
      } else if (savedEntry && savedEntry.position_sec > 2) {
        const nearEnd = savedEntry.duration_sec > 0 && savedEntry.position_sec >= savedEntry.duration_sec - 3;
        if (!nearEnd) resumeAt = savedEntry.position_sec;
      }

      streamController = await attachMediaStream(video, {
        url: resolved.proxyPath,
        type: resolved.type,
        useCdnHlsFallback: settings.useCdnHlsFallback !== false,
      });

      const onMetaLoaded = () => {
        if (isDestroyed) return;
        hideLoading();
        if (resumeAt > 0.5 && (!video.duration || resumeAt < video.duration - 1)) {
          video.currentTime = resumeAt;
          if (preserveTime !== null) {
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
        }
        updateTimeUI();
        video.play().catch(() => {
          // Autoplay might be blocked without user gesture; controls stay visible
          stage.classList.remove('controls-hidden');
        });
      };

      video.addEventListener('loadedmetadata', onMetaLoaded, { once: true });

      // Update side panel & load danmaku asynchronously without blocking video startup
      renderSidePanel();
      loadDanmakuForCurrentEpisode();
    } catch (err) {
      hideLoading();
      showToast(`流加载失败：${err.message}`, { duration: 4800 });
      container.querySelector('#player-stream-meta').innerHTML = `
        <span class="tag tag-err">解析失败</span>
        <span>${escapeHtml(err.message)}</span>
      `;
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
        btn.addEventListener('click', () => {
          const ep = eps[Number(btn.getAttribute('data-side-ep'))];
          if (ep) loadEpisodeStream(ep);
        });
      });
      return;
    }

    if (activeSideTab === 'sources') {
      const matches = session.allSourceMatches || [];
      sideBody.innerHTML = `
        <div style="margin-bottom:16px">
          <div style="font-size:12px;color:var(--text-tertiary);margin-bottom:8px">当前源线路（切换保留播放秒数）</div>
          <div style="display:flex;flex-direction:column;gap:6px">
            ${currentRoutes
              .map(
                (r, idx) => `
                <button class="pill-tab ${idx === currentRouteIndex ? 'active' : ''}" data-switch-route="${idx}" style="justify-content:space-between;width:100%">
                  <span>${escapeHtml(r.name)}</span>
                  <span style="opacity:0.7" class="tabular">${r.episodes.length} 集</span>
                </button>`
              )
              .join('')}
          </div>
        </div>

        <div style="margin-bottom:16px">
          <div style="font-size:12px;color:var(--text-tertiary);margin-bottom:8px">切换其他动漫源</div>
          <div style="display:flex;flex-direction:column;gap:6px">
            ${
              matches.length === 0
                ? `<div style="font-size:12.5px;color:var(--text-tertiary)">暂无其他可用源</div>`
                : matches
                    .map(
                      (src, idx) => `
                      <button class="pill-tab ${src.sourceId === currentSourceId ? 'active' : ''}" data-switch-source="${idx}" ${!src.ok || src.items.length === 0 ? 'disabled' : ''} style="justify-content:space-between;width:100%">
                        <span>${escapeHtml(src.sourceName)}</span>
                        <span style="opacity:0.7">${src.ok ? `${src.items.length} 条` : '不可用'}</span>
                      </button>`
                    )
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

      sideBody.querySelectorAll('[data-switch-route]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const newIdx = Number(btn.getAttribute('data-switch-route'));
          if (newIdx === currentRouteIndex) return;
          const keepTime = video.currentTime || 0;
          currentRouteIndex = newIdx;
          const newEps = currentRoutes[newIdx]?.episodes || [];
          const matchedEp = newEps.find((e) => Number(e.number) === Number(currentEpisode?.number)) || newEps[0];
          if (matchedEp) loadEpisodeStream(matchedEp, { preserveTime: keepTime });
        });
      });

      sideBody.querySelectorAll('[data-switch-source]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const src = matches[Number(btn.getAttribute('data-switch-source'))];
          if (!src || src.sourceId === currentSourceId || !src.items.length) return;
          const keepTime = video.currentTime || 0;
          try {
            const cand = src.items[0];
            const routes =
              Array.isArray(cand.routes) && cand.routes.length > 0
                ? cand.routes
                : (await api.getSourceDetail(src.sourceId, cand.id)).routes || [];
            if (!routes.length) {
              showToast('该源未解析出线路');
              return;
            }
            currentSourceId = src.sourceId;
            currentSourceName = src.sourceName;
            currentRoutes = routes;
            currentRouteIndex = 0;
            const matchedEp = routes[0].episodes.find((e) => Number(e.number) === Number(currentEpisode?.number)) || routes[0].episodes[0];
            if (matchedEp) loadEpisodeStream(matchedEp, { preserveTime: keepTime });
          } catch (err) {
            showToast(`切源失败：${err.message}`);
          }
        });
      });
      return;
    }

    // Danmaku tab
    const list = danmakuData.comments || [];
    const dmkSource = danmakuData.source || 'none';
    const dmkBadgeClass =
      dmkSource === 'bilibili' || dmkSource === 'dandanplay'
        ? 'tag-ok'
        : dmkSource === 'local-xml'
          ? 'tag-blue'
          : dmkSource === 'demo'
            ? 'tag-gold'
            : '';
    const dmkBadgeLabel =
      dmkSource === 'bilibili'
        ? 'B站公开弹幕'
        : dmkSource === 'dandanplay'
          ? '弹弹play 已匹配'
          : dmkSource === 'local-xml'
            ? '本地 XML 弹幕'
            : dmkSource === 'demo'
              ? '演示弹幕模式'
              : '未匹配到弹幕';

    sideBody.innerHTML = `
      <div style="display:flex;flex-direction:column;gap:10px;margin-bottom:14px">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:6px">
          <span class="tag ${dmkBadgeClass}">${dmkBadgeLabel}</span>
          <span style="font-size:12px;color:var(--text-tertiary)" class="tabular">${list.length} 条</span>
        </div>

        ${
          danmakuData.matched && (danmakuData.animeTitle || danmakuData.episodeTitle)
            ? `<div style="font-size:12px;color:var(--text-secondary);line-height:1.45;word-break:break-word">
                 ${escapeHtml(danmakuData.animeTitle || '')}${danmakuData.episodeTitle ? ` · ${escapeHtml(danmakuData.episodeTitle)}` : ''}
               </div>`
            : ''
        }

        ${
          !danmakuData.matched && dmkSource === 'none'
            ? `<div style="font-size:12px;color:var(--text-secondary);background:rgba(255,255,255,0.035);padding:8px 10px;border-radius:8px;line-height:1.5">
                 ${escapeHtml(danmakuData.error || '未自动匹配到弹幕库，可在下方手动搜索番名或粘贴 B站链接直载。')}
               </div>`
            : ''
        }

        <div>
          <form id="dmk-manual-search-form" style="display:flex;gap:6px">
            <input type="text" id="dmk-search-input" class="input" style="flex:1;height:30px;font-size:12px" value="${escapeHtml(animeTitle)}" placeholder="手动搜 B站 / 弹弹play 番名…" />
            <button type="submit" class="btn btn-sm">搜索</button>
          </form>
          <div id="dmk-search-results"></div>
        </div>

        <form id="dmk-bili-link-form" style="display:flex;gap:6px">
          <input type="text" id="dmk-bili-link-input" class="input" style="flex:1;height:30px;font-size:12px" placeholder="粘贴 B站链接 / BV / ep / ss 直载弹幕…" />
          <button type="submit" class="btn btn-sm" id="dmk-bili-link-btn">直载</button>
        </form>

        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:12px;color:var(--text-secondary)">
          <span>时间轴偏移：<strong class="tabular" id="dmk-offset-label">${dmkConfig.offsetSec > 0 ? '+' : ''}${dmkConfig.offsetSec.toFixed(1)}s</strong></span>
          <div style="display:flex;gap:4px">
            <button class="btn btn-sm" data-dmk-shift="-1">-1s</button>
            <button class="btn btn-sm" data-dmk-shift="0">归零</button>
            <button class="btn btn-sm" data-dmk-shift="1">+1s</button>
          </div>
        </div>

        <label class="btn btn-sm" style="width:100%;cursor:pointer">
          导入本地 B站/弹弹 XML 弹幕文件
          <input type="file" id="dmk-xml-file-input" accept=".xml" style="display:none" />
        </label>
      </div>

      <div style="border-top:1px solid var(--border-hairline);padding-top:10px">
        <div style="font-size:11.5px;color:var(--text-tertiary);margin-bottom:6px">弹幕列表（点击可跳转对应秒数）</div>
        <div style="display:flex;flex-direction:column;gap:2px">
          ${
            list.length === 0
              ? `<div style="font-size:12px;color:var(--text-tertiary);padding:8px 0">暂无弹幕，试试上方搜索或粘贴 B站链接</div>`
              : list
                  .slice(0, 160)
                  .map(
                    (c) => `
              <div class="danmaku-list-item" data-jump-sec="${c.time}">
                <span class="danmaku-list-time">${formatTime(c.time)}</span>
                <span class="danmaku-list-text">${escapeHtml(c.text)}</span>
              </div>`
                  )
                  .join('')
          }
        </div>
      </div>
    `;

    sideBody.querySelectorAll('[data-jump-sec]').forEach((row) => {
      row.addEventListener('click', () => {
        const sec = Number(row.getAttribute('data-jump-sec') || 0);
        if (Number.isFinite(sec)) {
          video.currentTime = sec;
          updateTimeUI();
        }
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
        container.querySelector('#side-tab-danmaku').textContent = `弹幕 (${parsed.count})`;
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
        if (animeId && currentEpisode && loaded.cid) {
          await api
            .bindDanmaku({
              animeId,
              episodeNumber: currentEpisode.number,
              dandanEpisodeId: loaded.cid,
              provider: 'bilibili',
              animeTitle: loaded.animeTitle,
              episodeTitle: loaded.episodeTitle,
              offsetSec: dmkConfig.offsetSec,
            })
            .catch(() => {});
        }
        danmakuData = {
          matched: true,
          source: 'bilibili',
          episodeId: loaded.cid,
          animeTitle: loaded.animeTitle,
          episodeTitle: loaded.episodeTitle,
          count: loaded.count,
          comments: loaded.comments,
        };
        danmakuEngine?.setComments(loaded.comments || []);
        container.querySelector('#side-tab-danmaku').textContent = `弹幕 (${loaded.count})`;
        showToast(`已直载 B站弹幕 ${loaded.count} 条并自动记住该集绑定`);
        renderSidePanel();
      } catch (err) {
        showToast(`B站弹幕加载失败：${err.message}`, { duration: 4500 });
        submitBtn.disabled = false;
        submitBtn.textContent = '直载';
      }
    });

    sideBody.querySelector('#dmk-manual-search-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const q = sideBody.querySelector('#dmk-search-input').value.trim();
      const box = sideBody.querySelector('#dmk-search-results');
      if (!q) return;
      box.style.marginTop = '6px';
      box.innerHTML = `<div style="font-size:12px;color:var(--text-tertiary)">正在查询 B站 / 弹弹play 弹幕库…</div>`;
      try {
        const res = await api.searchDanmaku(q, currentEpisode?.number || 1);
        const items = [];
        for (const a of res.animes || []) {
          const provider = a.provider || 'dandanplay';
          for (const ep of a.episodes || []) {
            items.push({
              provider: ep.provider || provider,
              animeTitle: a.animeTitle,
              episodeId: ep.episodeId || ep.cid,
              episodeTitle: ep.episodeTitle,
            });
          }
        }
        if (items.length === 0) {
          const errHint = res.errors?.length ? `（${escapeHtml(res.errors[0])}）` : '';
          box.innerHTML = `<div style="font-size:12px;color:var(--text-tertiary)">未搜索到匹配弹幕库${errHint}</div>`;
          return;
        }
        box.innerHTML = items
          .slice(0, 8)
          .map(
            (it) => `
            <button class="pill-tab" style="width:100%;justify-content:flex-start;gap:6px;margin-bottom:4px;font-size:12px;text-align:left" data-bind-dmk="${it.episodeId}" data-bind-provider="${escapeHtml(it.provider)}" data-bind-anime="${escapeHtml(it.animeTitle)}" data-bind-ep="${escapeHtml(it.episodeTitle)}">
              <span class="tag ${it.provider === 'bilibili' ? 'tag-blue' : 'tag-ok'}" style="font-size:10px;padding:1px 5px;flex-shrink:0">${it.provider === 'bilibili' ? 'B站' : '弹弹'}</span>
              <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(it.animeTitle)} · ${escapeHtml(it.episodeTitle)}</span>
            </button>`
          )
          .join('');
        box.querySelectorAll('[data-bind-dmk]').forEach((b) => {
          b.addEventListener('click', async () => {
            const epId = Number(b.getAttribute('data-bind-dmk'));
            const provider = b.getAttribute('data-bind-provider') || 'dandanplay';
            const aTitle = b.getAttribute('data-bind-anime');
            const eTitle = b.getAttribute('data-bind-ep');
            try {
              const loaded = await api.getDanmakuComments(epId, provider);
              await api.bindDanmaku({
                animeId,
                episodeNumber: currentEpisode.number,
                dandanEpisodeId: epId,
                provider,
                animeTitle: aTitle,
                episodeTitle: eTitle,
                offsetSec: dmkConfig.offsetSec,
              });
              danmakuData = { matched: true, source: provider, episodeId: epId, animeTitle: aTitle, episodeTitle: eTitle, count: loaded.count, comments: loaded.comments };
              danmakuEngine?.setComments(loaded.comments);
              container.querySelector('#side-tab-danmaku').textContent = `弹幕 (${loaded.count})`;
              showToast(`已绑定并加载 ${loaded.count} 条${provider === 'bilibili' ? 'B站' : '弹弹play'}弹幕`);
              renderSidePanel();
            } catch (err) {
              showToast(`弹幕加载失败：${err.message}`);
            }
          });
        });
      } catch (err) {
        box.innerHTML = `<div style="font-size:12px;color:#ff6961">${escapeHtml(err.message)}</div>`;
      }
    });
  }

  // ---- Wire Controls & Video Events ----
  video.volume = 0.9;

  video.addEventListener('play', () => {
    ctrlPlay.innerHTML = icon('pause');
    resetControlsHideTimer();
  });
  video.addEventListener('pause', () => {
    ctrlPlay.innerHTML = icon('play');
    stage.classList.remove('controls-hidden');
    persistProgress(true);
  });
  video.addEventListener('timeupdate', updateTimeUI);
  video.addEventListener('progress', updateTimeUI);
  video.addEventListener('waiting', () => showLoading('正在缓冲视频流…'));
  video.addEventListener('playing', hideLoading);
  video.addEventListener('canplay', hideLoading);
  video.addEventListener('ended', () => {
    persistProgress(true);
    if (autoPlayNext) {
      showToast('本集播放完毕，即将自动播放下一集…', { duration: 2200 });
      setTimeout(() => {
        if (!isDestroyed) playNextEpisode();
      }, 1500);
    }
  });
  video.addEventListener('animer-hls-error', (e) => {
    hideLoading();
    showToast(`HLS 播放提示：${e.detail}`, { duration: 5000 });
  });
  video.addEventListener('click', togglePlay);
  video.addEventListener('dblclick', toggleFullscreen);

  stage.addEventListener('mousemove', resetControlsHideTimer);
  stage.addEventListener('mouseleave', () => {
    if (!video.paused) stage.classList.add('controls-hidden');
  });

  ctrlPlay.addEventListener('click', togglePlay);
  container.querySelector('#ctrl-next').addEventListener('click', playNextEpisode);
  container.querySelector('#ctrl-skip-op').addEventListener('click', () => seekBy(skipOpSeconds));
  container.querySelector('#ctrl-theater').addEventListener('click', toggleTheater);
  container.querySelector('#ctrl-fullscreen').addEventListener('click', toggleFullscreen);
  ctrlDmkToggle.addEventListener('click', toggleDanmaku);

  // Scrubber seeking
  const calcScrubRatio = (clientX) => {
    const rect = scrubberWrap.getBoundingClientRect();
    return Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
  };
  scrubberWrap.addEventListener('mousemove', (e) => {
    if (!Number.isFinite(video.duration) || !video.duration) return;
    const ratio = calcScrubRatio(e.clientX);
    scrubberTip.style.left = `${ratio * 100}%`;
    scrubberTip.textContent = formatTime(ratio * video.duration);
  });
  scrubberWrap.addEventListener('click', (e) => {
    if (!Number.isFinite(video.duration) || !video.duration) return;
    const ratio = calcScrubRatio(e.clientX);
    video.currentTime = ratio * video.duration;
    updateTimeUI();
    persistProgress(true);
  });

  // Volume
  ctrlMute.addEventListener('click', () => {
    video.muted = !video.muted;
    ctrlMute.innerHTML = video.muted || video.volume === 0 ? icon('mute') : icon('volume');
    showOsd(video.muted ? '已静音' : `音量 ${Math.round(video.volume * 100)}%`);
  });
  ctrlVolume.addEventListener('input', () => {
    video.muted = false;
    video.volume = Number(ctrlVolume.value);
    ctrlMute.innerHTML = video.volume === 0 ? icon('mute') : icon('volume');
  });

  // Popovers (Speed & Danmaku Settings)
  ctrlSpeedBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    dmkPopover.classList.add('hidden');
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
    dmkPopover.classList.toggle('hidden');
  });

  const bindDmkRange = (id, key, labelId, fmt) => {
    const input = container.querySelector(`#${id}`);
    const label = container.querySelector(`#${labelId}`);
    input.addEventListener('input', () => {
      const val = Number(input.value);
      dmkConfig[key] = val;
      label.textContent = fmt(val);
      danmakuEngine?.updateConfig({ [key]: val });
    });
    input.addEventListener('change', () => {
      const settingKey = `danmaku${key.charAt(0).toUpperCase()}${key.slice(1)}`;
      api.updateSettings({ [settingKey]: dmkConfig[key] }).catch(() => {});
    });
  };
  bindDmkRange('dmk-opacity', 'opacity', 'dmk-val-opacity', (v) => `${Math.round(v * 100)}%`);
  bindDmkRange('dmk-size', 'fontSize', 'dmk-val-size', (v) => `${v}px`);
  bindDmkRange('dmk-speed', 'speed', 'dmk-val-speed', (v) => `${v.toFixed(1)}×`);
  bindDmkRange('dmk-area', 'area', 'dmk-val-area', (v) => `${Math.round(v * 100)}%`);

  container.querySelector('#dmk-hide-top').addEventListener('change', (e) => {
    dmkConfig.hideTop = e.target.checked;
    danmakuEngine?.updateConfig({ hideTop: dmkConfig.hideTop });
    api.updateSettings({ danmakuHideTop: dmkConfig.hideTop }).catch(() => {});
  });
  container.querySelector('#dmk-hide-bottom').addEventListener('change', (e) => {
    dmkConfig.hideBottom = e.target.checked;
    danmakuEngine?.updateConfig({ hideBottom: dmkConfig.hideBottom });
    api.updateSettings({ danmakuHideBottom: dmkConfig.hideBottom }).catch(() => {});
  });

  const onDocClick = (e) => {
    if (!e.target.closest('.popover-anchor')) {
      speedPopover.classList.add('hidden');
      dmkPopover.classList.add('hidden');
    }
  };
  document.addEventListener('click', onDocClick);

  // Side panel tab switching
  container.querySelectorAll('#player-side-tabs .side-tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      activeSideTab = btn.getAttribute('data-side');
      container.querySelectorAll('#player-side-tabs .side-tab-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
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
        seekBy(skipOpSeconds);
        break;
      case 'ArrowUp':
        e.preventDefault();
        video.muted = false;
        video.volume = Math.min(1, Number((video.volume + 0.05).toFixed(2)));
        ctrlVolume.value = String(video.volume);
        ctrlMute.innerHTML = icon('volume');
        showOsd(`音量 ${Math.round(video.volume * 100)}%`);
        break;
      case 'ArrowDown':
        e.preventDefault();
        video.volume = Math.max(0, Number((video.volume - 0.05).toFixed(2)));
        ctrlVolume.value = String(video.volume);
        ctrlMute.innerHTML = video.volume === 0 ? icon('mute') : icon('volume');
        showOsd(`音量 ${Math.round(video.volume * 100)}%`);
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
    setTimeout(() => danmakuEngine?.resize(), 60);
  };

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
    persistProgressBeacon();
    document.removeEventListener('keydown', onKeyDown);
    document.removeEventListener('fullscreenchange', onFullscreenChange);
    document.removeEventListener('webkitfullscreenchange', onFullscreenChange);
    document.removeEventListener('click', onDocClick);
    window.removeEventListener('pagehide', persistProgressBeacon);
    danmakuEngine?.destroy();
    streamController?.destroy();
  };
}
