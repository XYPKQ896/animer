import { api, formatTime } from '../../api.js';
import { icon } from '../../components/icons.js';
import { openShortcutsModal } from '../../components/modals.js';
import { initSlidingIndicator } from '../../components/motion.js';
import { showToast } from '../../components/toast.js';
import { AUDIO_PRESETS } from '../../player/audioEngine.js';
import { SUPER_RES_MODES } from '../../player/superResEngine.js';
import { SPEED_OPTIONS } from './playerTemplate.js';
import { evaluateSkipMarkers } from './skipMarkersController.js';

export function bindPlayerControls(ctx) {
  const { container, app, animeId, anime, animeTitle, dmkConfig, srConfig, audioConfig, playbackPrefs, dom, state, danmakuEngine } = ctx;
  const {
    stage,
    video,
    loadingOverlay,
    loadingText,
    osdEl,
    skipOpFloatingBtn,
    ctrlPip,
    scrubberWrap,
    scrubberPlayed,
    scrubberBuffered,
    scrubberThumbPos,
    scrubberTip,
    timeReadout,
    ctrlPlay,
    ctrlMute,
    ctrlVolume,
    superResPopover,
    audioPopover,
    ctrlSpeedBtn,
    speedPopover,
    ctrlDmkToggle,
    ctrlDmkSettings,
    dmkPopover,
    subPopover,
    sideBody,
  } = dom;

  const { skipOpSeconds, showSkipOpPill, autoSkipEdSeconds, initialVolume, initialMuted } = playbackPrefs;

  const dmkPopoverTabsIndicator = initSlidingIndicator(container.querySelector('#dmk-popover-tabs'), {
    itemSelector: '.dmk-popover-tab',
  });

  let hideControlsTimer = null;
  let osdTimer = null;
  let waitingOverlayTimer = null;
  let seekCommitTimer = null;
  let edSkipCountdownTimer = null;
  let volumePersistTimer = null;
  let nextHoverPrefetchTimer = null;
  let lastMediaSessionPosTs = 0;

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
      if (state.isDestroyed || video.paused || video.ended || video.readyState >= 3) return;
      loadingText.textContent = msg;
      loadingOverlay.classList.remove('hidden');
    }, 350);
  }

  function hideLoading() {
    clearTimeout(waitingOverlayTimer);
    loadingOverlay.classList.add('hidden');
  }

  function clearEdSkipCountdown() {
    clearTimeout(edSkipCountdownTimer);
    edSkipCountdownTimer = null;
  }

  function resetControlsHideTimer() {
    const wasHidden = stage.classList.contains('controls-hidden');
    stage.classList.remove('controls-hidden');
    if (wasHidden) {
      updateTimeUI({ force: true });
    }
    clearTimeout(hideControlsTimer);
    if (!video.paused && !state.isScrubbing) {
      hideControlsTimer = setTimeout(() => {
        if (!video.paused && !state.isScrubbing && !ctx.popovers?.isAnyOpen()) {
          stage.classList.add('controls-hidden');
        }
      }, 2800);
    }
  }

  function renderScrubberRatio(ratio, curSec, durSec) {
    const clamped = Math.max(0, Math.min(1, ratio));
    const pct = clamped * 100;
    scrubberPlayed.style.transform = `scaleX(${clamped})`;
    scrubberThumbPos.style.transform = `translate3d(${pct}%, 0, 0)`;
    const label = `${formatTime(curSec)} / ${formatTime(durSec)}`;
    if (label !== state.lastTimeLabel) {
      state.lastTimeLabel = label;
      timeReadout.textContent = label;
    }
  }

  function updateSkipOpAndEd(cur, dur) {
    const evalRes = evaluateSkipMarkers({
      currentTime: cur,
      duration: dur,
      markers: ctx.skipMarkers?.getMarkers() || null,
      defaultSkipOpSeconds: skipOpSeconds,
      defaultAutoSkipEdSeconds: autoSkipEdSeconds,
      showSkipOpPill,
      opSkipped: state.opSkippedThisEp,
      edSkipped: state.edAutoSkippedThisEp,
    });

    if (evalRes.shouldAutoSkipOp && !video.paused && evalRes.opTargetSec > cur + 1) {
      state.opSkippedThisEp = true;
      skipOpFloatingBtn?.classList.add('hidden');
      video.currentTime = evalRes.opTargetSec;
      showOsd(`自动跳过片头 → ${formatTime(evalRes.opTargetSec)}`);
      showToast(`已按本番设置自动跳过片头至 ${formatTime(evalRes.opTargetSec)}`, { duration: 2600 });
      ctx.progressFav?.scheduleDebouncedProgressPersist();
      return;
    }

    if (skipOpFloatingBtn) {
      skipOpFloatingBtn.classList.toggle('hidden', !evalRes.showOpPill);
      const valSpan = skipOpFloatingBtn.querySelector('.tabular');
      if (valSpan && evalRes.opLabel) valSpan.textContent = evalRes.opLabel;
    }

    if (evalRes.shouldAutoSkipEd && state.autoPlayNext && !video.paused) {
      const nextEp = ctx.streamFailover?.getNextEpisodeObj();
      if (nextEp) {
        state.edAutoSkippedThisEp = true;
        clearEdSkipCountdown();
        showToast('已进入片尾，即将自动跳转下一集…', {
          duration: 3800,
          actionLabel: '取消本次',
          onAction: () => {
            clearEdSkipCountdown();
          },
        });
        edSkipCountdownTimer = setTimeout(() => {
          edSkipCountdownTimer = null;
          if (!state.isDestroyed) ctx.streamFailover?.playNextEpisode();
        }, 3500);
      }
    }
  }

  function updateMediaSessionMetadata() {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator) || typeof window.MediaMetadata !== 'function') {
      return;
    }
    try {
      const epLabel = state.currentEpisode?.title || `第 ${state.currentEpisode?.number || 1} 话`;
      const rawCover = anime.coverLarge || anime.cover || '/img/app-icon.png';
      let absCover = rawCover;
      try {
        absCover = new URL(rawCover, window.location.origin).href;
      } catch {
        // keep raw
      }
      navigator.mediaSession.metadata = new window.MediaMetadata({
        title: `${animeTitle} · ${epLabel}`,
        artist: state.currentSourceName || 'Animer',
        album: animeTitle,
        artwork: [{ src: absCover, sizes: '512x512', type: 'image/jpeg' }],
      });
    } catch {
      // ignore unsupported MediaMetadata errors
    }
  }

  function updateMediaSessionPosition(force = false) {
    if (
      typeof navigator === 'undefined' ||
      !('mediaSession' in navigator) ||
      typeof navigator.mediaSession.setPositionState !== 'function'
    ) {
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
      if (state.isDestroyed) return;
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

    if (!state.isScrubbing && dur > 0) {
      ctx.streamFailover?.maybePrewarmNextEpisode(rawCur, dur);
      updateSkipOpAndEd(rawCur, dur);
      updateMediaSessionPosition(false);
    }

    // Skip DOM updates while controls are hidden for zero main-thread/compositor overhead
    if (!force && !state.isScrubbing && stage.classList.contains('controls-hidden')) {
      return;
    }

    const cur =
      state.isScrubbing && dur > 0
        ? state.scrubRatio * dur
        : state.pendingSeekTarget !== null
          ? state.pendingSeekTarget
          : rawCur;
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
    state.currentPlaybackRate = clamped;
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
    const isBurst = now - state.lastSeekTapTs < 240 && state.pendingSeekTarget !== null;
    state.lastSeekTapTs = now;

    const baseTime = isBurst ? state.pendingSeekTarget : Number(video.currentTime || 0);
    const target = Math.max(0, Math.min(video.duration - 0.1, baseTime + deltaSec));
    state.pendingSeekTarget = target;
    state.pendingSeekDelta = isBurst ? state.pendingSeekDelta + deltaSec : deltaSec;

    const totalDelta = state.pendingSeekDelta;
    showOsd(`${totalDelta >= 0 ? '快进' : '快退'} ${Math.abs(totalDelta)} 秒 (${formatTime(target)})`);
    updateTimeUI({ force: true });

    const commitSeek = () => {
      if (state.isDestroyed || state.pendingSeekTarget === null) return;
      const finalTarget = state.pendingSeekTarget;
      state.pendingSeekTarget = null;
      state.pendingSeekDelta = 0;
      video.currentTime = finalTarget;
      updateTimeUI({ force: true });
      ctx.progressFav?.scheduleDebouncedProgressPersist();
    };

    clearTimeout(seekCommitTimer);
    if (!isBurst) {
      video.currentTime = target;
      ctx.progressFav?.scheduleDebouncedProgressPersist();
      seekCommitTimer = setTimeout(() => {
        state.pendingSeekTarget = null;
        state.pendingSeekDelta = 0;
      }, 240);
    } else {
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
    state.theaterMode = !state.theaterMode;
    container.querySelector('#player-layout')?.classList.toggle('theater-mode', state.theaterMode);
    container.querySelector('#ctrl-theater')?.classList.toggle('active', state.theaterMode);
    showOsd(state.theaterMode ? '已进入宽屏模式' : '已退出宽屏模式');
  }

  function triggerSkipOp() {
    if (ctx.skipMarkers?.performManualSkipOp) {
      ctx.skipMarkers.performManualSkipOp();
      return;
    }
    state.opSkippedThisEp = true;
    skipOpFloatingBtn?.classList.add('hidden');
    seekBy(skipOpSeconds);
  }

  // ---- Wire Controls & Video Events ----
  video.volume = initialVolume;
  video.muted = initialMuted;
  video.playbackRate = state.currentPlaybackRate;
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
    bindMsAction('previoustrack', () => ctx.streamFailover?.playPrevEpisode());
    bindMsAction('nexttrack', () => ctx.streamFailover?.playNextEpisode());
    bindMsAction('seekbackward', (d) => seekBy(-(d?.seekOffset || 10)));
    bindMsAction('seekforward', (d) => seekBy(d?.seekOffset || 10));
    bindMsAction('seekto', (d) => {
      if (Number.isFinite(d?.seekTime) && Number.isFinite(video.duration) && video.duration > 0) {
        video.currentTime = Math.max(0, Math.min(video.duration - 0.1, d.seekTime));
        updateTimeUI({ force: true });
        updateMediaSessionPosition(true);
        ctx.progressFav?.scheduleDebouncedProgressPersist();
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
    ctx.progressFav?.persistProgress(true);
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
  const syncHeatmapWithVideo = () => {
    if (!state.isDestroyed && Number.isFinite(video.duration) && video.duration > 5) {
      ctx.heatmap?.setData(danmakuEngine?.getProcessedComments() || [], video.duration);
    }
  };
  video.addEventListener('loadedmetadata', syncHeatmapWithVideo);
  video.addEventListener('durationchange', syncHeatmapWithVideo);
  video.addEventListener('timeupdate', () => updateTimeUI());
  video.addEventListener('progress', () => updateTimeUI());
  video.addEventListener('waiting', () => scheduleBufferingOverlay('正在缓冲视频流…'));
  video.addEventListener('playing', () => {
    ctx.streamFailover?.clearStartupTimeout();
    hideLoading();
  });
  video.addEventListener('canplay', () => {
    ctx.streamFailover?.clearStartupTimeout();
    hideLoading();
  });
  video.addEventListener('ended', () => {
    ctx.progressFav?.persistProgress(true);
    ctx.progressFav?.maybeAutoTrackFavoriteStatus(ctx.progressFav.getProgressPayload(), { isEnded: true });
    if (state.autoPlayNext) {
      const hasNext = Boolean(ctx.streamFailover?.getNextEpisodeObj());
      if (hasNext) {
        showToast('本集播放完毕，即将自动播放下一集…', { duration: 2200 });
        setTimeout(() => {
          if (!state.isDestroyed) ctx.streamFailover?.playNextEpisode();
        }, 1500);
      }
    }
  });
  video.addEventListener('animer-hls-error', (e) => {
    ctx.streamFailover?.handleStreamFailure(e.detail || '播放异常', {
      myLoadSeq: state.streamLoadSeq,
      preserveTime: video.currentTime || 0,
      epObj: state.currentEpisode,
    });
  });
  video.addEventListener('click', togglePlay);
  video.addEventListener('dblclick', toggleFullscreen);

  stage.addEventListener('mousemove', resetControlsHideTimer);
  stage.addEventListener('mouseleave', () => {
    if (!video.paused && !state.isScrubbing) stage.classList.add('controls-hidden');
  });

  ctrlPlay.addEventListener('click', togglePlay);
  const ctrlNextBtn = container.querySelector('#ctrl-next');
  ctrlNextBtn.addEventListener('click', () => ctx.streamFailover?.playNextEpisode());
  ctrlNextBtn.addEventListener('mouseenter', () => {
    clearTimeout(nextHoverPrefetchTimer);
    nextHoverPrefetchTimer = setTimeout(() => {
      const nextEp = ctx.streamFailover?.getNextEpisodeObj();
      if (!state.isDestroyed && state.currentSourceId && nextEp?.url) {
        api.prefetchEpisodeStream(state.currentSourceId, nextEp.url, { prewarmHls: true });
      }
    }, 180);
  });
  ctrlNextBtn.addEventListener('mouseleave', () => clearTimeout(nextHoverPrefetchTimer));
  container.querySelector('#ctrl-skip-op').addEventListener('click', triggerSkipOp);
  skipOpFloatingBtn?.addEventListener('click', triggerSkipOp);
  ctrlPip?.addEventListener('click', togglePictureInPicture);
  container.querySelector('#ctrl-theater').addEventListener('click', toggleTheater);
  container.querySelector('#ctrl-fullscreen').addEventListener('click', toggleFullscreen);
  ctrlDmkToggle.addEventListener('click', () => ctx.sidePanel?.toggleDanmaku());

  // GPU-composited scrubber with smooth pointer-capture dragging
  const calcScrubRatio = (clientX) => {
    const rect = scrubberWrap.getBoundingClientRect();
    return Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
  };
  const updateHoverTip = (ratio) => {
    if (!Number.isFinite(video.duration) || !video.duration) return;
    scrubberTip.style.left = `${ratio * 100}%`;
    const timeText = formatTime(ratio * video.duration);
    const density = ctx.heatmap?.getDensityAtRatio?.(ratio);
    if (density?.isHighEnergy) {
      scrubberTip.textContent = `${timeText} · 高能 ${density.count} 条`;
    } else {
      scrubberTip.textContent = timeText;
    }
  };
  scrubberWrap.addEventListener('pointermove', (e) => {
    if (!Number.isFinite(video.duration) || !video.duration) return;
    const ratio = calcScrubRatio(e.clientX);
    ctx.heatmap?.setHoverRatio?.(ratio);
    updateHoverTip(ratio);
    if (state.isScrubbing) {
      state.scrubRatio = ratio;
      renderScrubberRatio(ratio, ratio * video.duration, video.duration);
    }
  });
  scrubberWrap.addEventListener('pointerleave', () => {
    if (!state.isScrubbing) ctx.heatmap?.setHoverRatio?.(null);
  });
  scrubberWrap.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || !Number.isFinite(video.duration) || !video.duration) return;
    e.preventDefault();
    state.isScrubbing = true;
    state.scrubRatio = calcScrubRatio(e.clientX);
    scrubberWrap.classList.add('dragging');
    try {
      scrubberWrap.setPointerCapture(e.pointerId);
    } catch {
      // ignore if capture unavailable
    }
    updateHoverTip(state.scrubRatio);
    renderScrubberRatio(state.scrubRatio, state.scrubRatio * video.duration, video.duration);
  });
  const finishScrub = (e, commit = true) => {
    if (!state.isScrubbing) return;
    state.isScrubbing = false;
    scrubberWrap.classList.remove('dragging');
    try {
      if (e && scrubberWrap.hasPointerCapture(e.pointerId)) {
        scrubberWrap.releasePointerCapture(e.pointerId);
      }
    } catch {
      // ignore
    }
    if (commit && Number.isFinite(video.duration) && video.duration > 0) {
      const target = state.scrubRatio * video.duration;
      video.currentTime = target;
      updateTimeUI({ force: true });
      ctx.progressFav?.scheduleDebouncedProgressPersist();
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

  // Speed & Danmaku Settings Popovers (managed by unified ctx.popovers)
  ctx.popovers?.register('speed', {
    popoverEl: speedPopover,
    anchorEl: ctrlSpeedBtn,
    cap: 280,
  });
  ctx.popovers?.register('danmaku', {
    popoverEl: dmkPopover,
    anchorEl: ctrlDmkSettings,
    cap: 440,
    onOpen: () => requestAnimationFrame(() => dmkPopoverTabsIndicator.sync(false)),
  });

  ctrlSpeedBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    ctx.popovers?.toggle('speed');
  });
  speedPopover.querySelectorAll('.speed-option').forEach((btn) => {
    btn.addEventListener('click', () => {
      setSpeed(Number(btn.getAttribute('data-speed')));
      ctx.popovers?.close('speed');
    });
  });

  ctrlDmkSettings.addEventListener('click', (e) => {
    e.stopPropagation();
    ctx.popovers?.toggle('danmaku');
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
        ctx.sidePanel?.syncDanmakuTabCount();
        if (state.activeSideTab === 'danmaku') ctx.sidePanel?.renderSidePanel();
      }
    });
  };
  bindDmkCheck('dmk-safe-area', 'safeArea', 'danmakuSafeArea');
  bindDmkCheck('dmk-massive-mode', 'massiveMode', 'danmakuMassiveMode');
  bindDmkCheck('dmk-follow-speed', 'followSpeed', 'danmakuFollowSpeed');
  bindDmkCheck('dmk-disable-color', 'disableColor', 'danmakuDisableColor');
  bindDmkCheck('dmk-auto-scale', 'autoScaleFont', 'danmakuAutoScaleFont');
  container.querySelector('#dmk-heatmap-enabled')?.addEventListener('change', (e) => {
    dmkConfig.heatmapEnabled = Boolean(e.target.checked);
    ctx.heatmap?.setEnabled(dmkConfig.heatmapEnabled);
    if (dmkConfig.heatmapEnabled) syncHeatmapWithVideo();
    api.updateSettings({ danmakuHeatmapEnabled: dmkConfig.heatmapEnabled }).catch(() => {});
  });
  bindDmkCheck('dmk-merge', 'merge', 'danmakuMerge', true);
  bindDmkCheck('dmk-hide-scroll', 'hideScroll', 'danmakuHideScroll');
  bindDmkCheck('dmk-hide-top', 'hideTop', 'danmakuHideTop');
  bindDmkCheck('dmk-hide-bottom', 'hideBottom', 'danmakuHideBottom');

  // Kazumi sub-source filter pills
  dmkPopover.querySelectorAll('[data-dmk-src]').forEach((chip) => {
    chip.addEventListener('click', (e) => {
      e.stopPropagation();
      const key = chip.getAttribute('data-dmk-src');
      dmkConfig[key] = !dmkConfig[key];
      chip.classList.toggle('active', dmkConfig[key]);
      danmakuEngine?.updateConfig({ [key]: dmkConfig[key] });
      const settingKey = `danmaku${key.charAt(0).toUpperCase()}${key.slice(1)}`;
      api.updateSettings({ [settingKey]: dmkConfig[key] }).catch(() => {});
      ctx.sidePanel?.syncDanmakuTabCount();
      if (state.activeSideTab === 'danmaku') ctx.sidePanel?.renderSidePanel();
    });
  });

  dmkPopover.querySelector('#dmk-open-shield-panel')?.addEventListener('click', () => {
    ctx.popovers?.close('danmaku');
    ctx.sidePanel?.openDanmakuSideTab();
    setTimeout(() => sideBody.querySelector('#dmk-shield-input')?.focus(), 40);
  });

  // External player & navigation actions
  container.querySelector('#launch-iina-btn').addEventListener('click', () => ctx.streamFailover?.launchExternal('iina'));
  container.querySelector('#launch-mpv-btn').addEventListener('click', () => ctx.streamFailover?.launchExternal('mpv'));
  container.querySelector('#copy-proxy-url-btn').addEventListener('click', () => {
    if (!state.currentStream?.proxyUrl) return;
    navigator.clipboard?.writeText(state.currentStream.proxyUrl).then(
      () => showToast('已复制本地流媒体代理地址，可直接粘贴到 IINA / mpv'),
      () => showToast(state.currentStream.proxyUrl, { duration: 5000 })
    );
  });
  container.querySelector('#player-back-detail-btn').addEventListener('click', () => {
    if (state.isLocalMode) {
      app.navigate('library', { tab: 'offline' });
    } else {
      app.navigate('detail', { id: animeId });
    }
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
        ctx.sidePanel?.toggleDanmaku();
        break;
      case 'c':
      case 'C':
        e.preventDefault();
        ctx.subtitles?.toggleSubtitle();
        break;
      case 'g':
      case 'G':
        e.preventDefault();
        if (e.shiftKey) {
          ctx.screenshot?.toggleMode();
        } else {
          ctx.screenshot?.captureScreenshot();
        }
        break;
      case 'u':
      case 'U': {
        e.preventDefault();
        const order = SUPER_RES_MODES.map((m) => m.id);
        const nextMode = order[(order.indexOf(srConfig.mode) + 1) % order.length];
        ctx.mediaEffects?.setSuperResMode(nextMode);
        break;
      }
      case 'a':
      case 'A': {
        e.preventDefault();
        const order = AUDIO_PRESETS.map((p) => p.id);
        const nextMode = order[(order.indexOf(audioConfig.mode) + 1) % order.length];
        ctx.mediaEffects?.setAudioPreset(nextMode);
        break;
      }
      case 'n':
      case 'N':
        e.preventDefault();
        ctx.streamFailover?.playNextEpisode();
        break;
      case 'p':
      case 'P':
        e.preventDefault();
        ctx.streamFailover?.playPrevEpisode();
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
          ctx.progressFav?.persistProgress(true);
        }
    }
  };

  const onFullscreenChange = () => {
    setTimeout(() => {
      danmakuEngine?.resize();
      ctx.mediaEffects?.superResEngine?.syncCanvasSize();
      if (ctx.mediaEffects?.superResEngine?.isActive()) {
        ctx.mediaEffects.superResEngine.renderFrame(true);
      }
      ctx.mediaEffects?.syncCompareOverlayGeometry();
    }, 60);
  };

  document.addEventListener('keydown', onKeyDown);
  document.addEventListener('fullscreenchange', onFullscreenChange);
  document.addEventListener('webkitfullscreenchange', onFullscreenChange);

  function destroy() {
    clearTimeout(hideControlsTimer);
    clearTimeout(osdTimer);
    clearTimeout(waitingOverlayTimer);
    clearTimeout(seekCommitTimer);
    clearEdSkipCountdown();
    clearTimeout(volumePersistTimer);
    clearTimeout(nextHoverPrefetchTimer);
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
    dmkPopoverTabsIndicator.destroy();
  }

  return {
    showOsd,
    showLoading,
    scheduleBufferingOverlay,
    hideLoading,
    clearEdSkipCountdown,
    resetControlsHideTimer,
    updateTimeUI,
    updateMediaSessionMetadata,
    updateMediaSessionPosition,
    setSpeed,
    togglePlay,
    seekBy,
    toggleFullscreen,
    toggleTheater,
    togglePictureInPicture,
    triggerSkipOp,
    destroy,
  };
}
