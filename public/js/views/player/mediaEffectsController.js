import { api } from '../../api.js';
import { initSlidingIndicator } from '../../components/motion.js';
import { showToast } from '../../components/toast.js';
import { AUDIO_EQ_BANDS, AUDIO_PRESETS, AUDIO_PRESET_MAP, AudioEnhanceEngine } from '../../player/audioEngine.js';
import { SUPER_RES_MODES, SUPER_RES_MODE_MAP, SuperResEngine } from '../../player/superResEngine.js';

export function createMediaEffectsController(ctx) {
  const { container, srConfig, audioConfig, dom, state } = ctx;
  const {
    stage,
    video,
    srCanvas,
    srCompareOverlay,
    srCompareDivider,
    ctrlSuperResBtn,
    ctrlSuperResLabel,
    superResPopover,
    srMetricsBadge,
    srCompareToggle,
    ctrlAudioBtn,
    audioPopover,
    audioStatusBadge,
    audioAbBtn,
    audioSpectrumCanvas,
    speedPopover,
    dmkPopover,
  } = dom;

  const audioTabsIndicator = initSlidingIndicator(container.querySelector('#audio-popover-tabs'), {
    itemSelector: '.dmk-popover-tab',
  });

  let srCompareEnabled = false;
  let srCompareRatio = 0.5;
  let srMetricsState = null;
  let audioStatusState = null;
  let activeAudioTab = 'presets';
  let audioSpectrumRaf = null;
  let audioSpectrumLastTs = 0;

  let superResEngine = null;
  let audioEngine = null;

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
      if (state.isDestroyed) return;
      srMetricsState = metrics;
      updateSuperResUI(metrics);
    },
    onUnsupported: (msg) => {
      if (!state.isDestroyed) showToast(msg, { duration: 4000 });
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
    if (audioSpectrumRaf !== null || !audioSpectrumCanvas || state.isDestroyed) return;
    const ctx2d = audioSpectrumCanvas.getContext('2d');
    if (!ctx2d) return;

    const draw = (ts) => {
      if (state.isDestroyed || audioPopover.classList.contains('hidden') || activeAudioTab !== 'eq') {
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

  function updateAudioUI(status = audioStatusState) {
    const presetInfo = AUDIO_PRESET_MAP[audioConfig.mode] || AUDIO_PRESETS[0];
    const requested = Boolean(audioEngine?.isEnhancementRequested());
    const abBypass = Boolean(status?.abBypass);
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
      audioStatusBadge.classList.toggle('active', activeVisual && !status?.blockedByNativeHls);
      if (status?.unsupported) {
        audioStatusBadge.textContent = 'Web Audio 不可用';
      } else if (status?.blockedByNativeHls) {
        audioStatusBadge.textContent = '原生 HLS 原声';
      } else if (!requested) {
        audioStatusBadge.textContent = '原声直出';
      } else if (abBypass) {
        audioStatusBadge.textContent = 'A/B 原声直出';
      } else if (status?.pendingGesture) {
        audioStatusBadge.textContent = '点击激活 DSP';
      } else if (status?.active && status?.sampleRate) {
        audioStatusBadge.textContent = `${presetInfo.shortLabel} · ${Math.round(status.sampleRate / 1000)}kHz`;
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
        } else if (status?.blockedByNativeHls) {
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
    onStatusChange: (status) => {
      if (state.isDestroyed) return;
      audioStatusState = status;
      updateAudioUI(status);
    },
    onUnsupported: (msg) => {
      if (!state.isDestroyed) showToast(msg, { duration: 4000 });
    },
  });
  window.__ANIMER_AUDIO_ENGINE__ = audioEngine;
  audioStatusState = audioEngine.getDebugState();
  updateAudioUI(audioStatusState);

  function maybeReloadForWebkitAudio() {
    if (
      !state.isDestroyed &&
      state.currentEpisode &&
      state.currentStream?.type === 'hls' &&
      audioEngine?.isEnhancementRequested() &&
      audioEngine?.isBlockedByNativeHls()
    ) {
      const keepTime = Number(video.currentTime || 0);
      showToast('正在切换 MSE 通道以启用实时音质增强…', { duration: 2400 });
      ctx.streamFailover?.loadEpisodeStream(state.currentEpisode, { preserveTime: keepTime, isAutoFailover: false });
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
      ctx.controls?.showOsd(preset.id === 'off' ? '音质增强：原声直出' : `音质增强：${preset.label}`);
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
      ctx.controls?.showOsd(nextMode === 'off' ? '超分辨率：已关闭' : `超分辨率：${label}`);
    }
  }

  function openSuperResPopover() {
    speedPopover.classList.add('hidden');
    dmkPopover.classList.add('hidden');
    audioPopover.classList.add('hidden');
    ctx.subtitles?.closePopover();
    stopAudioSpectrumLoop();
    stage.classList.remove('controls-hidden');
    superResPopover.classList.remove('hidden');
    updateSuperResUI(superResEngine?.getDebugState());
  }

  function openAudioPopover() {
    speedPopover.classList.add('hidden');
    dmkPopover.classList.add('hidden');
    superResPopover.classList.add('hidden');
    ctx.subtitles?.closePopover();
    stage.classList.remove('controls-hidden');
    fitAudioPopoverHeight();
    audioPopover.classList.remove('hidden');
    updateAudioUI(audioEngine?.getDebugState());
    requestAnimationFrame(() => audioTabsIndicator.sync(false));
    if (activeAudioTab === 'eq') startAudioSpectrumLoop();
  }

  function closePopovers() {
    superResPopover.classList.add('hidden');
    audioPopover.classList.add('hidden');
    stopAudioSpectrumLoop();
  }

  function setStreamEngine(engine) {
    audioStatusState = audioEngine?.setStreamEngine(engine) || audioStatusState;
    updateAudioUI(audioStatusState);
  }

  function isEnhancementRequested() {
    return Boolean(audioEngine?.isEnhancementRequested());
  }

  // ---- Wire Super-Res & Audio Popover Controls ----
  ctrlSuperResBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    speedPopover.classList.add('hidden');
    dmkPopover.classList.add('hidden');
    audioPopover.classList.add('hidden');
    ctx.subtitles?.closePopover();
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
    ctx.subtitles?.closePopover();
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
    ctx.controls?.showOsd(
      nextBypass ? 'A/B 对比：当前为原声直出' : `A/B 对比：已切回 ${AUDIO_PRESET_MAP[audioConfig.mode]?.label || '增强'}`
    );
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
    ctx.controls?.showOsd(`已恢复「${preset.label}」预设曲线`);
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
    ctx.controls?.showOsd(srCompareEnabled ? '已开启原画 / 超分分屏对比（可左右拖动）' : '已关闭分屏对比');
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

  const stageResizeObserver =
    typeof ResizeObserver === 'function'
      ? new ResizeObserver(() => {
          if (!state.isDestroyed && !audioPopover.classList.contains('hidden')) {
            fitAudioPopoverHeight();
          }
        })
      : null;
  stageResizeObserver?.observe(stage);

  function destroy() {
    stopAudioSpectrumLoop();
    stageResizeObserver?.disconnect();
    audioTabsIndicator.destroy();
    superResEngine?.destroy();
    if (window.__ANIMER_SUPERRES_ENGINE__ === superResEngine) {
      delete window.__ANIMER_SUPERRES_ENGINE__;
    }
    audioEngine?.destroy();
    if (window.__ANIMER_AUDIO_ENGINE__ === audioEngine) {
      delete window.__ANIMER_AUDIO_ENGINE__;
    }
  }

  return {
    superResEngine,
    audioEngine,
    updateSuperResUI,
    updateAudioUI,
    syncCompareOverlayGeometry,
    fitAudioPopoverHeight,
    startAudioSpectrumLoop,
    stopAudioSpectrumLoop,
    setSuperResMode,
    setAudioPreset,
    isEnhancementRequested,
    setStreamEngine,
    openSuperResPopover,
    openAudioPopover,
    closePopovers,
    destroy,
  };
}
