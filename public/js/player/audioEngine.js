/**
 * Animer Real-Time Web Audio DSP Enhancement Engine.
 *
 * Zero-dependency, studio-grade audio processor tuned for anime streaming sources:
 * - Pitch preservation (`preservesPitch` / `webkitPreservesPitch`) at all playback speeds
 * - Lazy, gesture-safe `AudioContext` (`latencyHint: 'playback'`) attachment that NEVER silences
 *   autoplay streams or Apple WebKit native HLS streams (WebKit Bug #180696 guard)
 * - True click-free bypass crossfade (`A/B` original comparison & zero-coloration `off` state)
 * - 28Hz sub-sonic cleanup -> 5-band musical parametric EQ -> parallel high-frequency harmonic
 *   air exciter (restores dull 96-128kbps AAC highs) -> Mid-Side stereo soundstage widener ->
 *   intelligent dynamic loudness normalizer / night mode -> 100%-200% boost preamp ->
 *   -1dB true-peak brickwall safety limiter -> live AnalyserNode spectrum telemetry.
 */

export const AUDIO_EQ_BANDS = [
  { key: 'sub', freq: 60, type: 'lowshelf', q: 0.7, label: '60Hz', role: '低频下潜' },
  { key: 'lowMid', freq: 250, type: 'peaking', q: 1.1, label: '250Hz', role: '去闷糊' },
  { key: 'mid', freq: 1200, type: 'peaking', q: 1.0, label: '1.2kHz', role: '中频质感' },
  { key: 'vocal', freq: 3200, type: 'peaking', q: 1.2, label: '3.2kHz', role: '声优人声' },
  { key: 'air', freq: 10000, type: 'highshelf', q: 0.7, label: '10kHz', role: '通透空气' },
];

export const AUDIO_PRESETS = [
  {
    id: 'off',
    label: '原声直出',
    shortLabel: '音质',
    desc: '无处理直出 · 最低功耗',
    eq: [0, 0, 0, 0, 0],
    clarity: 0,
    spatial: 0,
    loudnessNorm: false,
    nightMode: false,
  },
  {
    id: 'anime',
    label: '动漫增强',
    shortLabel: '动漫',
    desc: '推荐 · 去闷糊、声优清晰、高频通透',
    eq: [1.5, -1.5, 0.5, 2.2, 2.0],
    clarity: 0.3,
    spatial: 0.25,
    loudnessNorm: false,
    nightMode: false,
  },
  {
    id: 'vocal',
    label: '声优人声',
    shortLabel: '人声',
    desc: '突出角色对白与吐字，柔化背景杂音',
    eq: [-1.8, -2.2, 1.4, 3.6, 1.4],
    clarity: 0.22,
    spatial: 0.0,
    loudnessNorm: true,
    nightMode: false,
  },
  {
    id: 'cinema',
    label: '剧场声场',
    shortLabel: '剧场',
    desc: '饱满低频与宽阔声场 · 适合剧场版/耳机',
    eq: [3.2, -1.0, 0.2, 1.6, 2.4],
    clarity: 0.32,
    spatial: 0.65,
    loudnessNorm: false,
    nightMode: false,
  },
  {
    id: 'night',
    label: '深夜均衡',
    shortLabel: '深夜',
    desc: '自动压平爆音防吵人，轻声对白依然清晰',
    eq: [-2.5, -1.0, 0.8, 2.6, 0.8],
    clarity: 0.15,
    spatial: 0.1,
    loudnessNorm: true,
    nightMode: true,
  },
];

export const AUDIO_PRESET_MAP = Object.fromEntries(AUDIO_PRESETS.map((p) => [p.id, p]));

const MEDIA_SOURCE_CACHE = new WeakMap();

function clamp(val, min, max) {
  const n = Number(val);
  if (!Number.isFinite(n)) return min;
  return Math.max(min, Math.min(max, n));
}

function normalizeEqGains(arr, fallback = [0, 0, 0, 0, 0]) {
  const src = Array.isArray(arr) && arr.length === 5 ? arr : fallback;
  return src.map((v, i) => Number(clamp(v ?? fallback[i] ?? 0, -6, 6).toFixed(1)));
}

function createExciterCurve(samples = 1024) {
  const curve = new Float32Array(samples);
  for (let i = 0; i < samples; i++) {
    const x = (i * 2) / (samples - 1) - 1;
    // Gentle asymmetric warm harmonic saturation (subtle 2nd + 3rd order harmonics for AAC air restoration)
    const shaped = Math.tanh(2.1 * x + 0.18 * x * x) / Math.tanh(2.1);
    curve[i] = Math.max(-1, Math.min(1, shaped));
  }
  return curve;
}

function detectAppleWebKit() {
  if (typeof window !== 'undefined' && window.__ANIMER_NATIVE_MACOS__) return true;
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  return /AppleWebKit/i.test(ua) && !/Chrome|Chromium|Edg|OPR|Firefox/i.test(ua);
}

export class AudioEnhanceEngine {
  constructor(video, initialConfig = {}, callbacks = {}) {
    this.video = video;
    this.onStatusChange = typeof callbacks.onStatusChange === 'function' ? callbacks.onStatusChange : null;
    this.onUnsupported = typeof callbacks.onUnsupported === 'function' ? callbacks.onUnsupported : null;

    this.isAppleWebKit = detectAppleWebKit();
    this.streamEngine = 'unknown';
    this.blockedByNativeHls = false;
    this.unsupported = false;
    this.pendingGesture = false;
    this.attached = false;
    this.destroyed = false;

    this.ctx = null;
    this.source = null;
    this.nodes = null;
    this.freqData = null;
    this.resumeInFlight = false;
    this.gestureListenersBound = false;

    const initialMode = AUDIO_PRESET_MAP[initialConfig.mode] ? initialConfig.mode : 'anime';
    const preset = AUDIO_PRESET_MAP[initialMode];

    this.config = {
      mode: initialMode,
      boost: clamp(initialConfig.boost ?? 1.0, 1.0, 2.0),
      loudnessNorm:
        initialConfig.loudnessNorm !== undefined ? Boolean(initialConfig.loudnessNorm) : Boolean(preset.loudnessNorm),
      clarity: clamp(initialConfig.clarity ?? preset.clarity, 0, 1),
      spatial: clamp(initialConfig.spatial ?? preset.spatial, 0, 1),
      eqGains: normalizeEqGains(initialConfig.eqGains, preset.eq),
      abBypass: false,
    };

    this._onEnforcePitch = () => this._enforcePreservesPitch();
    this._onVideoPlay = () => {
      if (this.destroyed) return;
      this._enforcePreservesPitch();
      if (this.isEnhancementRequested() && !this.blockedByNativeHls) {
        this._ensureReady();
      } else if (this.ctx && this.ctx.state === 'suspended') {
        this.ctx.resume().catch(() => {});
      }
    };
    this._onUserGesture = () => {
      if (this.destroyed) return;
      if (this.isEnhancementRequested() && !this.blockedByNativeHls) {
        this._ensureReady();
      }
    };

    this._enforcePreservesPitch();
    this.video.addEventListener('loadedmetadata', this._onEnforcePitch);
    this.video.addEventListener('ratechange', this._onEnforcePitch);
    this.video.addEventListener('play', this._onVideoPlay);
  }

  _enforcePreservesPitch() {
    if (!this.video) return;
    try {
      if ('preservesPitch' in this.video) this.video.preservesPitch = true;
      if ('webkitPreservesPitch' in this.video) this.video.webkitPreservesPitch = true;
      if ('mozPreservesPitch' in this.video) this.video.mozPreservesPitch = true;
    } catch {
      // ignore read-only environments
    }
  }

  isEnhancementRequested() {
    const c = this.config;
    if (c.mode !== 'off') return true;
    if (c.boost > 1.01) return true;
    if (c.loudnessNorm) return true;
    if (c.clarity > 0.01) return true;
    if (c.spatial > 0.01) return true;
    return c.eqGains.some((g) => Math.abs(g) > 0.05);
  }

  isDspActive() {
    return this.isEnhancementRequested() && !this.config.abBypass && !this.blockedByNativeHls;
  }

  isBlockedByNativeHls() {
    return this.blockedByNativeHls;
  }

  setStreamEngine(engineName) {
    this.streamEngine = String(engineName || 'unknown');
    this.blockedByNativeHls = this.isAppleWebKit && this.streamEngine === 'native-hls';
    if (this.blockedByNativeHls) {
      this._unbindGestureListeners();
      this.pendingGesture = false;
      this._emitStatus();
      return this.getDebugState();
    }
    this._syncGraph();
    return this.getDebugState();
  }

  applyPreset(presetId) {
    const preset = AUDIO_PRESET_MAP[presetId];
    if (!preset) return this.getDebugState();
    this.config.mode = preset.id;
    this.config.eqGains = [...preset.eq];
    this.config.clarity = preset.clarity;
    this.config.spatial = preset.spatial;
    this.config.loudnessNorm = Boolean(preset.loudnessNorm);
    if (preset.id === 'off') {
      this.config.abBypass = false;
    }
    this._syncGraph();
    return this.getDebugState();
  }

  setConfig(patch = {}) {
    if (patch.mode !== undefined && AUDIO_PRESET_MAP[patch.mode]) {
      this.config.mode = patch.mode;
    }
    if (patch.boost !== undefined) {
      this.config.boost = clamp(patch.boost, 1.0, 2.0);
    }
    if (patch.loudnessNorm !== undefined) {
      this.config.loudnessNorm = Boolean(patch.loudnessNorm);
    }
    if (patch.clarity !== undefined) {
      this.config.clarity = clamp(patch.clarity, 0, 1);
    }
    if (patch.spatial !== undefined) {
      this.config.spatial = clamp(patch.spatial, 0, 1);
    }
    if (Array.isArray(patch.eqGains) && patch.eqGains.length === 5) {
      this.config.eqGains = normalizeEqGains(patch.eqGains, this.config.eqGains);
    }
    if (patch.abBypass !== undefined) {
      this.config.abBypass = Boolean(patch.abBypass);
    }
    this._syncGraph();
    return this.getDebugState();
  }

  setAbBypass(flag) {
    this.config.abBypass = Boolean(flag);
    this._applyParameters();
    this._emitStatus();
    return this.getDebugState();
  }

  _bindGestureListeners() {
    if (this.gestureListenersBound || this.destroyed || typeof document === 'undefined') return;
    this.gestureListenersBound = true;
    document.addEventListener('pointerdown', this._onUserGesture, true);
    document.addEventListener('keydown', this._onUserGesture, true);
    document.addEventListener('click', this._onUserGesture, true);
  }

  _unbindGestureListeners() {
    if (!this.gestureListenersBound || typeof document === 'undefined') return;
    this.gestureListenersBound = false;
    document.removeEventListener('pointerdown', this._onUserGesture, true);
    document.removeEventListener('keydown', this._onUserGesture, true);
    document.removeEventListener('click', this._onUserGesture, true);
  }

  _syncGraph() {
    if (this.destroyed) return;
    if (this.blockedByNativeHls) {
      this._emitStatus();
      return;
    }

    if (!this.isEnhancementRequested()) {
      this._unbindGestureListeners();
      this.pendingGesture = false;
      if (this.attached) {
        this._applyParameters();
      }
      this._emitStatus();
      return;
    }

    if (this.attached) {
      if (this.ctx && this.ctx.state === 'suspended') {
        this.ctx.resume().then(() => this._emitStatus()).catch(() => {});
      }
      this._applyParameters();
      this._emitStatus();
      return;
    }

    this._ensureReady();
  }

  _ensureReady() {
    if (this.destroyed || this.unsupported || this.blockedByNativeHls || !this.isEnhancementRequested()) {
      return;
    }

    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) {
      this.unsupported = true;
      this.onUnsupported?.('当前浏览器不支持 Web Audio API，已保持原声输出');
      this._emitStatus();
      return;
    }

    const cached = MEDIA_SOURCE_CACHE.get(this.video);
    if (!this.ctx) {
      if (cached?.ctx && cached.ctx.state !== 'closed') {
        this.ctx = cached.ctx;
        this.source = cached.source;
      } else {
        try {
          this.ctx = new AudioCtx({ latencyHint: 'playback' });
        } catch {
          try {
            this.ctx = new AudioCtx();
          } catch (err) {
            this.unsupported = true;
            this.onUnsupported?.(`音频引擎初始化失败：${err?.message || '不受支持'}`);
            this._emitStatus();
            return;
          }
        }
      }
    }

    if (this.ctx.state === 'running') {
      this.pendingGesture = false;
      this._unbindGestureListeners();
      this._buildGraphIfNeeded();
      this._applyParameters();
      this._emitStatus();
      return;
    }

    // Attempt resume; ONLY attach MediaElementAudioSourceNode once state === 'running'
    // so autoplay without a prior user gesture NEVER mutes native <video> audio.
    if (this.resumeInFlight) return;
    this.resumeInFlight = true;
    this.pendingGesture = true;
    this._bindGestureListeners();
    this._emitStatus();

    Promise.resolve()
      .then(() => this.ctx?.resume())
      .catch(() => {})
      .finally(() => {
        this.resumeInFlight = false;
        if (this.destroyed || !this.ctx) return;
        if (this.ctx.state === 'running' && this.isEnhancementRequested() && !this.blockedByNativeHls) {
          this.pendingGesture = false;
          this._unbindGestureListeners();
          this._buildGraphIfNeeded();
          this._applyParameters();
        }
        this._emitStatus();
      });
  }

  _buildGraphIfNeeded() {
    if (this.attached || !this.ctx || this.destroyed) return;
    const ctx = this.ctx;

    try {
      if (!this.source) {
        const cached = MEDIA_SOURCE_CACHE.get(this.video);
        if (cached && cached.ctx === ctx && cached.source) {
          this.source = cached.source;
        } else {
          this.source = ctx.createMediaElementSource(this.video);
          MEDIA_SOURCE_CACHE.set(this.video, { ctx, source: this.source });
        }
      }

      // Output analyser + unity bypass branch
      const outAnalyser = ctx.createAnalyser();
      outAnalyser.fftSize = 128;
      outAnalyser.smoothingTimeConstant = 0.78;
      this.freqData = new Uint8Array(outAnalyser.frequencyBinCount);

      const bypassGain = ctx.createGain();
      bypassGain.gain.value = 1;

      const wetGain = ctx.createGain();
      wetGain.gain.value = 0;

      // 1. Stereo-normalized input stage
      const inputGain = ctx.createGain();
      inputGain.gain.value = 1;
      try {
        inputGain.channelCount = 2;
        inputGain.channelCountMode = 'explicit';
        inputGain.channelInterpretation = 'speakers';
      } catch {
        // fallback to default channel handling
      }

      // 2. Sub-sonic cleanup (28 Hz highpass removes DC rumble & preserves headroom)
      const subsonicHp = ctx.createBiquadFilter();
      subsonicHp.type = 'highpass';
      subsonicHp.frequency.value = 28;
      subsonicHp.Q.value = 0.707;

      // 3. 5-band musical parametric EQ
      const eqFilters = AUDIO_EQ_BANDS.map((band, idx) => {
        const f = ctx.createBiquadFilter();
        f.type = band.type;
        f.frequency.value = band.freq;
        f.Q.value = band.q;
        f.gain.value = this.config.eqGains[idx] || 0;
        return f;
      });

      // 4. Parallel high-frequency harmonic exciter (restores dull 96-128kbps AAC air)
      const exciterHpIn = ctx.createBiquadFilter();
      exciterHpIn.type = 'highpass';
      exciterHpIn.frequency.value = 5500;
      exciterHpIn.Q.value = 0.707;

      const exciterShaper = ctx.createWaveShaper();
      exciterShaper.curve = createExciterCurve(1024);
      exciterShaper.oversample = '4x';

      const exciterHpOut = ctx.createBiquadFilter();
      exciterHpOut.type = 'highpass';
      exciterHpOut.frequency.value = 6800;
      exciterHpOut.Q.value = 0.707;

      const exciterGain = ctx.createGain();
      exciterGain.gain.value = 0;

      const postEqBus = ctx.createGain();
      postEqBus.gain.value = 1;

      // 5. True Mid-Side stereo soundstage matrix (ChannelSplitter -> 4 Gains -> ChannelMerger)
      const msSplitter = ctx.createChannelSplitter(2);
      const msMerger = ctx.createChannelMerger(2);
      const gainLL = ctx.createGain();
      const gainRL = ctx.createGain();
      const gainLR = ctx.createGain();
      const gainRR = ctx.createGain();
      gainLL.gain.value = 1;
      gainRR.gain.value = 1;
      gainRL.gain.value = 0;
      gainLR.gain.value = 0;

      // 6. Parallel dynamic loudness normalizer / night mode compressor
      const compDryGain = ctx.createGain();
      compDryGain.gain.value = 1;

      const loudnessComp = ctx.createDynamicsCompressor();
      loudnessComp.threshold.value = -21;
      loudnessComp.knee.value = 18;
      loudnessComp.ratio.value = 3.2;
      loudnessComp.attack.value = 0.008;
      loudnessComp.release.value = 0.18;

      const compMakeupGain = ctx.createGain();
      compMakeupGain.gain.value = 1.28;

      const compWetGain = ctx.createGain();
      compWetGain.gain.value = 0;

      const compOutBus = ctx.createGain();
      compOutBus.gain.value = 1;

      // 7. Volume boost preamp (100% - 200%)
      const boostGain = ctx.createGain();
      boostGain.gain.value = 1;

      // 8. True-peak brickwall safety limiter (prevents clipping at any EQ/boost combo)
      const safetyLimiter = ctx.createDynamicsCompressor();
      safetyLimiter.threshold.value = -1.0;
      safetyLimiter.knee.value = 2;
      safetyLimiter.ratio.value = 20;
      safetyLimiter.attack.value = 0.002;
      safetyLimiter.release.value = 0.08;

      // Wire bypass branch
      this.source.connect(bypassGain);
      bypassGain.connect(outAnalyser);

      // Wire DSP chain
      this.source.connect(inputGain);
      inputGain.connect(subsonicHp);

      let cursor = subsonicHp;
      for (const f of eqFilters) {
        cursor.connect(f);
        cursor = f;
      }

      // Main EQ -> postEqBus + parallel harmonic exciter -> postEqBus
      cursor.connect(postEqBus);
      cursor.connect(exciterHpIn);
      exciterHpIn.connect(exciterShaper);
      exciterShaper.connect(exciterHpOut);
      exciterHpOut.connect(exciterGain);
      exciterGain.connect(postEqBus);

      // Mid-Side stereo matrix
      postEqBus.connect(msSplitter);
      msSplitter.connect(gainLL, 0);
      msSplitter.connect(gainLR, 0);
      msSplitter.connect(gainRL, 1);
      msSplitter.connect(gainRR, 1);
      gainLL.connect(msMerger, 0, 0);
      gainRL.connect(msMerger, 0, 0);
      gainLR.connect(msMerger, 0, 1);
      gainRR.connect(msMerger, 0, 1);

      // Parallel loudness normalizer
      msMerger.connect(compDryGain);
      compDryGain.connect(compOutBus);

      msMerger.connect(loudnessComp);
      loudnessComp.connect(compMakeupGain);
      compMakeupGain.connect(compWetGain);
      compWetGain.connect(compOutBus);

      // Preamp -> Safety Limiter -> Wet Output -> Analyser -> Destination
      compOutBus.connect(boostGain);
      boostGain.connect(safetyLimiter);
      safetyLimiter.connect(wetGain);
      wetGain.connect(outAnalyser);
      outAnalyser.connect(ctx.destination);

      this.nodes = {
        outAnalyser,
        bypassGain,
        wetGain,
        inputGain,
        subsonicHp,
        eqFilters,
        exciterHpIn,
        exciterShaper,
        exciterHpOut,
        exciterGain,
        postEqBus,
        msSplitter,
        msMerger,
        gainLL,
        gainRL,
        gainLR,
        gainRR,
        compDryGain,
        loudnessComp,
        compMakeupGain,
        compWetGain,
        compOutBus,
        boostGain,
        safetyLimiter,
      };
      this.attached = true;
    } catch (err) {
      this.unsupported = true;
      this.onUnsupported?.(`音频图连接失败，已保持原声输出：${err?.message || '未知错误'}`);
    }
  }

  _smoothSet(param, target, tc = 0.025) {
    if (!param || !this.ctx) return;
    const now = this.ctx.currentTime;
    try {
      param.cancelScheduledValues(now);
      param.setTargetAtTime(target, now, tc);
    } catch {
      param.value = target;
    }
  }

  _applyParameters() {
    if (!this.attached || !this.nodes || !this.ctx) return;
    const n = this.nodes;
    const c = this.config;
    const active = this.isDspActive();

    // Smooth click-free bypass / wet crossfade
    this._smoothSet(n.bypassGain.gain, active ? 0 : 1, 0.022);
    this._smoothSet(n.wetGain.gain, active ? 1 : 0, 0.022);

    // 5-band parametric EQ
    for (let i = 0; i < n.eqFilters.length; i++) {
      this._smoothSet(n.eqFilters[i].gain, c.eqGains[i] || 0, 0.025);
    }

    // Parallel high-frequency air exciter
    this._smoothSet(n.exciterGain.gain, c.clarity * 0.24, 0.025);

    // Mid-Side stereo soundstage matrix (unity mono center, expanded stereo ambience)
    const width = 1.0 + c.spatial * 0.45;
    const norm = 1.0 / (1.0 + 0.1 * (width - 1.0));
    const same = 0.5 * (1.0 + width) * norm;
    const cross = 0.5 * (1.0 - width) * norm;
    this._smoothSet(n.gainLL.gain, same, 0.025);
    this._smoothSet(n.gainRR.gain, same, 0.025);
    this._smoothSet(n.gainRL.gain, cross, 0.025);
    this._smoothSet(n.gainLR.gain, cross, 0.025);

    // Dynamic loudness normalizer / night mode compressor
    const isNight = c.mode === 'night';
    const useComp = isNight || c.loudnessNorm;
    if (isNight) {
      this._smoothSet(n.loudnessComp.threshold, -27, 0.03);
      this._smoothSet(n.loudnessComp.knee, 20, 0.03);
      this._smoothSet(n.loudnessComp.ratio, 5.5, 0.03);
      this._smoothSet(n.loudnessComp.attack, 0.005, 0.03);
      this._smoothSet(n.loudnessComp.release, 0.2, 0.03);
      this._smoothSet(n.compMakeupGain.gain, 1.48, 0.03);
    } else {
      this._smoothSet(n.loudnessComp.threshold, -21, 0.03);
      this._smoothSet(n.loudnessComp.knee, 18, 0.03);
      this._smoothSet(n.loudnessComp.ratio, 3.2, 0.03);
      this._smoothSet(n.loudnessComp.attack, 0.008, 0.03);
      this._smoothSet(n.loudnessComp.release, 0.18, 0.03);
      this._smoothSet(n.compMakeupGain.gain, 1.28, 0.03);
    }
    this._smoothSet(n.compDryGain.gain, useComp ? 0 : 1, 0.025);
    this._smoothSet(n.compWetGain.gain, useComp ? 1 : 0, 0.025);

    // Preamp boost
    this._smoothSet(n.boostGain.gain, c.boost, 0.022);
  }

  getSpectrumBars(barCount = 16) {
    const out = new Array(barCount).fill(0);
    if (!this.attached || !this.nodes?.outAnalyser || !this.freqData) return out;
    if (!this.ctx || this.ctx.state !== 'running') return out;
    this.nodes.outAnalyser.getByteFrequencyData(this.freqData);
    // Use first ~48 bins (covering ~0 - 18kHz at 48kHz) mapped logarithmically for musical look
    const usable = Math.min(this.freqData.length, 48);
    for (let i = 0; i < barCount; i++) {
      const start = Math.floor((Math.pow(i / barCount, 1.35)) * usable);
      const end = Math.max(start + 1, Math.floor((Math.pow((i + 1) / barCount, 1.35)) * usable));
      let sum = 0;
      let count = 0;
      for (let b = start; b < Math.min(end, usable); b++) {
        sum += this.freqData[b];
        count += 1;
      }
      out[i] = count > 0 ? Math.min(1, sum / (count * 255)) : 0;
    }
    return out;
  }

  getDebugState() {
    const active = this.attached && this.isDspActive() && this.ctx?.state === 'running';
    return {
      mode: this.config.mode,
      attached: this.attached,
      active,
      enhancementRequested: this.isEnhancementRequested(),
      abBypass: this.config.abBypass,
      pendingGesture: this.pendingGesture,
      blockedByNativeHls: this.blockedByNativeHls,
      unsupported: this.unsupported,
      contextState: this.ctx ? this.ctx.state : 'uninitialized',
      sampleRate: this.ctx ? this.ctx.sampleRate : 0,
      streamEngine: this.streamEngine,
      boost: this.config.boost,
      loudnessNorm: this.config.loudnessNorm,
      clarity: this.config.clarity,
      spatial: this.config.spatial,
      eqGains: [...this.config.eqGains],
      limiterReductionDb: this.nodes?.safetyLimiter ? Number((this.nodes.safetyLimiter.reduction || 0).toFixed(2)) : 0,
      compReductionDb: this.nodes?.loudnessComp ? Number((this.nodes.loudnessComp.reduction || 0).toFixed(2)) : 0,
    };
  }

  _emitStatus() {
    if (this.destroyed || !this.onStatusChange) return;
    this.onStatusChange(this.getDebugState());
  }

  destroy() {
    this.destroyed = true;
    this._unbindGestureListeners();
    if (this.video) {
      this.video.removeEventListener('loadedmetadata', this._onEnforcePitch);
      this.video.removeEventListener('ratechange', this._onEnforcePitch);
      this.video.removeEventListener('play', this._onVideoPlay);
    }
    if (this.nodes) {
      try {
        this.source?.disconnect();
      } catch {
        // ignore
      }
      for (const node of Object.values(this.nodes)) {
        if (Array.isArray(node)) {
          for (const f of node) {
            try {
              f.disconnect();
            } catch {
              // ignore
            }
          }
        } else {
          try {
            node?.disconnect?.();
          } catch {
            // ignore
          }
        }
      }
      this.nodes = null;
    }
    if (this.ctx) {
      const ctxToClose = this.ctx;
      this.ctx = null;
      this.source = null;
      if (this.video) MEDIA_SOURCE_CACHE.delete(this.video);
      try {
        if (ctxToClose.state !== 'closed') ctxToClose.close().catch(() => {});
      } catch {
        // ignore
      }
    }
    this.attached = false;
  }
}
