/**
 * Kazumi / Predidit/canvas_danmaku-inspired High-Performance Retina Canvas Danmaku Engine.
 *
 * Key optimizations replicated from Predidit/canvas_danmaku:
 * 1. Offscreen Canvas sprite caching: each danmaku's stroked + filled text (+ ×N merge badge
 *    or selfSend pill) is rasterized ONCE on spawn at devicePixelRatio; animation frames only
 *    call ctx.drawImage(), eliminating per-frame strokeText/font layout overhead.
 * 2. Zero-GPU idle pause (Kazumi #591): stops requestAnimationFrame automatically whenever
 *    danmaku is disabled, video is paused, or no active/upcoming comments remain.
 * 3. Full Kazumi option set: duration, staticDuration, fontSize (+ autoScaleFont), fontWeight,
 *    strokeWidth, lineHeight, opacity, area, safeArea (subtitle protection), massiveMode,
 *    hideScroll/hideTop/hideBottom, disableColor, followSpeed, pakku-style merge (×N),
 *    originPlatform toggles (BiliBili/Gamer/DanDan/Other), and keyword/regex shield rules.
 */

export function compileShieldRules(rules = []) {
  const matchers = [];
  for (const raw of rules || []) {
    const rule = String(raw || '').trim();
    if (!rule) continue;
    if (rule.length >= 2 && rule.startsWith('/') && rule.lastIndexOf('/') > 0) {
      const lastSlash = rule.lastIndexOf('/');
      const pattern = rule.slice(1, lastSlash);
      const flags = rule.slice(lastSlash + 1).replace(/[^gimsuy]/g, '') || 'i';
      try {
        const re = new RegExp(pattern, flags);
        matchers.push((text) => re.test(text));
        continue;
      } catch {
        // invalid regex falls back to substring
      }
    }
    const lower = rule.toLowerCase();
    matchers.push((text) => text.toLowerCase().includes(lower));
  }
  return matchers;
}

export function processDanmakuList(rawComments = [], config = {}) {
  const {
    sourceBilibili = true,
    sourceAnimeko = true,
    sourceTencent = true,
    sourceIqiyi = true,
    sourceGamer = true,
    sourceDandan = true,
    sourceOther = true,
    shieldRules = [],
    merge = true,
    mergeWindowSec = 15,
  } = config;

  const rawCount = Array.isArray(rawComments) ? rawComments.length : 0;
  if (rawCount === 0) {
    return { comments: [], rawCount: 0, shieldedCount: 0, sourceHiddenCount: 0, mergedRemovedCount: 0 };
  }

  const matchers = compileShieldRules(shieldRules);
  let shieldedCount = 0;
  let sourceHiddenCount = 0;
  const filtered = [];

  for (const c of rawComments) {
    const plat =
      c.originPlatform ||
      (['bilibili', 'animeko', 'tencent', 'iqiyi', 'gamer'].includes(c.source)
        ? c.source
        : c.source === 'dandanplay'
          ? 'dandan'
          : 'other');
    if (
      (plat === 'bilibili' && !sourceBilibili) ||
      (plat === 'animeko' && !sourceAnimeko) ||
      (plat === 'tencent' && !sourceTencent) ||
      (plat === 'iqiyi' && !sourceIqiyi) ||
      (plat === 'gamer' && !sourceGamer) ||
      (plat === 'dandan' && !sourceDandan) ||
      (plat === 'other' && !sourceOther)
    ) {
      sourceHiddenCount++;
      continue;
    }
    const txt = String(c.text || '');
    if (matchers.length > 0 && matchers.some((fn) => fn(txt))) {
      shieldedCount++;
      continue;
    }
    filtered.push(c);
  }

  filtered.sort((a, b) => a.time - b.time);

  if (!merge || filtered.length <= 1) {
    return {
      comments: filtered.map((c) => ({ ...c, count: c.count || 1 })),
      rawCount,
      shieldedCount,
      sourceHiddenCount,
      mergedRemovedCount: 0,
    };
  }

  const win = Math.max(1, Number(mergeWindowSec) || 15);
  const lastByKey = new Map();
  const merged = [];
  let mergedRemovedCount = 0;

  for (const c of filtered) {
    const normKey = String(c.text || '')
      .toLowerCase()
      .replace(/[\s!！?？~～.。,，、·]+/g, '')
      .replace(/(.)\1{2,}/g, '$1$1');
    if (!normKey) continue;
    const prev = lastByKey.get(normKey);
    if (prev && c.time - prev.time <= win) {
      prev.count = (prev.count || 1) + 1;
      mergedRemovedCount++;
    } else {
      const cloned = { ...c, count: c.count || 1 };
      lastByKey.set(normKey, cloned);
      merged.push(cloned);
    }
  }

  return {
    comments: merged,
    rawCount,
    shieldedCount,
    sourceHiddenCount,
    mergedRemovedCount,
  };
}

export class DanmakuEngine {
  constructor(canvas, video, initialConfig = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.video = video;

    this.config = {
      enabled: true,
      opacity: 0.85,
      fontSize: 22,
      fontWeight: 600,
      strokeWidth: 1.5,
      lineHeight: 1.4,
      duration: 8.0,
      staticDuration: 4.0,
      area: 0.75,
      safeArea: true,
      massiveMode: false,
      offsetSec: 0,
      hideScroll: false,
      hideTop: false,
      hideBottom: false,
      disableColor: false,
      followSpeed: true,
      autoScaleFont: false,
      merge: true,
      mergeWindowSec: 15,
      sourceBilibili: true,
      sourceAnimeko: true,
      sourceTencent: true,
      sourceIqiyi: true,
      sourceGamer: true,
      sourceDandan: true,
      sourceOther: true,
      shieldRules: [],
      ...initialConfig,
    };

    this.rawComments = [];
    this.comments = [];
    this.stats = { rawCount: 0, shieldedCount: 0, sourceHiddenCount: 0, mergedRemovedCount: 0 };
    this.cursor = 0;
    this.active = [];
    this.rafId = null;
    this.lastFrameTs = 0;
    this.width = 0;
    this.height = 0;
    this.dpr = Math.min(2, window.devicePixelRatio || 1);
    this.destroyed = false;

    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(canvas);
    this.resize();

    this._onSeeked = () => {
      this.resetForCurrentTime();
      if (!this.video.paused && this.config.enabled) this.startLoop();
    };
    this._onPlay = () => {
      if (!this.width || !this.height) this.resize();
      if (this.config.enabled) this.startLoop();
    };
    this._onPlaying = () => {
      if (!this.width || !this.height) this.resize();
      if (this.config.enabled && (this.active.length > 0 || this.cursor < this.comments.length)) {
        this.startLoop();
      }
    };
    this._onLoadedData = () => {
      if (!this.width || !this.height) this.resize();
    };
    this._onTimeUpdate = () => {
      if (this.destroyed || !this.config.enabled) return;
      if (!this.width || !this.height) this.resize();
      if (!this.video.paused && !this.video.ended && !this.rafId) {
        if (this.active.length > 0 || this.cursor < this.comments.length) {
          this.startLoop();
        }
      }
    };
    this._onPause = () => {
      this.stopLoop();
      this.renderOnce();
    };
    this._onEnded = () => {
      this.stopLoop();
      this.renderOnce();
    };
    this._onRateChange = () => {
      this.recomputeActiveSpeeds();
    };

    video.addEventListener('seeked', this._onSeeked);
    video.addEventListener('play', this._onPlay);
    video.addEventListener('playing', this._onPlaying);
    video.addEventListener('loadeddata', this._onLoadedData);
    video.addEventListener('timeupdate', this._onTimeUpdate);
    video.addEventListener('pause', this._onPause);
    video.addEventListener('ended', this._onEnded);
    video.addEventListener('ratechange', this._onRateChange);
  }

  getEffectiveFontSize() {
    const base = Math.max(12, Math.min(44, Number(this.config.fontSize || 22)));
    if (!this.config.autoScaleFont || !this.height) return base;
    // Reference 540px player stage height (Kazumi responsive viewport scaling)
    const scale = Math.max(0.72, Math.min(1.55, this.height / 540));
    return Math.round(base * scale);
  }

  getFontString(sizePx) {
    const weight = Math.max(300, Math.min(800, Number(this.config.fontWeight || 600)));
    return `${weight} ${sizePx}px -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", sans-serif`;
  }

  resize() {
    const rect = this.canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const prevHeight = this.height;
    this.dpr = Math.min(2, window.devicePixelRatio || 1);
    this.width = rect.width;
    this.height = rect.height;
    this.canvas.width = Math.round(rect.width * this.dpr);
    this.canvas.height = Math.round(rect.height * this.dpr);
    this.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    if (this.config.autoScaleFont && Math.abs(prevHeight - this.height) > 24 && this.active.length > 0) {
      this.rebuildActiveSprites();
    }
    this.renderOnce();
  }

  setComments(list = []) {
    this.rawComments = Array.isArray(list) ? list : [];
    this.reprocessComments();
    if (!this.video.paused && this.config.enabled && this.comments.length > 0) {
      this.startLoop();
    }
    return this.stats;
  }

  reprocessComments() {
    const res = processDanmakuList(this.rawComments, this.config);
    this.comments = res.comments;
    this.stats = {
      rawCount: res.rawCount,
      shieldedCount: res.shieldedCount,
      sourceHiddenCount: res.sourceHiddenCount,
      mergedRemovedCount: res.mergedRemovedCount,
    };
    this.resetForCurrentTime();
    return this.stats;
  }

  getProcessedComments() {
    return this.comments;
  }

  getStats() {
    return { ...this.stats, activeDisplayCount: this.comments.length };
  }

  updateConfig(patch = {}) {
    const prev = this.config;
    const next = { ...prev, ...patch };
    const filterKeys = [
      'merge',
      'mergeWindowSec',
      'sourceBilibili',
      'sourceAnimeko',
      'sourceTencent',
      'sourceIqiyi',
      'sourceGamer',
      'sourceDandan',
      'sourceOther',
      'shieldRules',
    ];
    const spriteKeys = ['fontSize', 'fontWeight', 'strokeWidth', 'disableColor', 'autoScaleFont'];
    const speedKeys = ['duration', 'followSpeed'];

    const filterChanged = filterKeys.some((k) => patch[k] !== undefined && JSON.stringify(patch[k]) !== JSON.stringify(prev[k]));
    const spriteChanged = spriteKeys.some((k) => patch[k] !== undefined && patch[k] !== prev[k]);
    const speedChanged = speedKeys.some((k) => patch[k] !== undefined && patch[k] !== prev[k]);
    const offsetChanged = patch.offsetSec !== undefined && patch.offsetSec !== prev.offsetSec;

    this.config = next;

    if (!this.config.enabled) {
      this.stopLoop();
      this.clearCanvas();
      return this.stats;
    }

    if (filterChanged) {
      this.reprocessComments();
    } else if (offsetChanged) {
      this.resetForCurrentTime();
    } else {
      if (spriteChanged) this.rebuildActiveSprites();
      if (speedChanged) this.recomputeActiveSpeeds();
      if (this.config.hideScroll || this.config.hideTop || this.config.hideBottom) {
        this.active = this.active.filter((item) => {
          if (item.mode === 'scroll' && this.config.hideScroll) return false;
          if (item.mode === 'top' && this.config.hideTop) return false;
          if (item.mode === 'bottom' && this.config.hideBottom) return false;
          return true;
        });
      }
      this.renderOnce();
    }

    if (!this.video.paused && !this.video.ended) {
      this.startLoop();
    }
    return this.stats;
  }

  /**
   * Injects a local user-sent danmaku with canvas_danmaku's `selfSend` highlight outline.
   */
  sendLocal(text, { mode = 'scroll', color = '#ffffff' } = {}) {
    const clean = String(text || '').trim();
    if (!clean) return;
    const item = {
      id: `self-${Date.now()}`,
      time: (this.video.currentTime || 0) - this.config.offsetSec,
      mode,
      color,
      text: clean,
      count: 1,
      selfSend: true,
      source: 'self',
      originPlatform: 'other',
    };
    this.spawn(item);
    this.renderOnce();
    if (!this.video.paused && this.config.enabled) this.startLoop();
  }

  resetForCurrentTime() {
    this.active = [];
    const now = (this.video.currentTime || 0) - this.config.offsetSec;
    let lo = 0;
    let hi = this.comments.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.comments[mid].time < now) lo = mid + 1;
      else hi = mid;
    }
    this.cursor = lo;
    this.clearCanvas();
  }

  clearCanvas() {
    if (!this.ctx) return;
    this.ctx.clearRect(0, 0, this.width, this.height);
  }

  startLoop() {
    if (this.rafId || this.destroyed || !this.config.enabled) return;
    this.lastFrameTs = performance.now();
    const tick = (nowTs) => {
      if (this.destroyed) {
        this.rafId = null;
        return;
      }
      const dt = Math.min(0.06, Math.max(0, (nowTs - this.lastFrameTs) / 1000));
      this.lastFrameTs = nowTs;
      const shouldContinue = this.step(dt);
      if (shouldContinue) {
        this.rafId = requestAnimationFrame(tick);
      } else {
        this.rafId = null;
      }
    };
    this.rafId = requestAnimationFrame(tick);
  }

  stopLoop() {
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  /**
   * Pre-renders one danmaku item into a DPR-scaled offscreen sprite canvas.
   * Replicates Predidit/canvas_danmaku's cached Paragraph rendering model.
   */
  buildSprite(item) {
    const fontSize = this.getEffectiveFontSize();
    const strokeWidth = Math.max(0, Math.min(5, Number(this.config.strokeWidth ?? 1.5)));
    const count = Number(item.count || 1);
    const badgeText = count > 1 ? `×${count}` : '';
    const fillColor = this.config.disableColor ? '#ffffff' : item.color || '#ffffff';

    const measureCtx = this.ctx;
    measureCtx.font = this.getFontString(fontSize);
    const mainWidth = Math.ceil(measureCtx.measureText(item.text).width);

    let badgeWidth = 0;
    const badgeFontSize = Math.max(11, Math.round(fontSize * 0.62));
    if (badgeText) {
      measureCtx.font = `700 ${badgeFontSize}px -apple-system, BlinkMacSystemFont, sans-serif`;
      badgeWidth = Math.ceil(measureCtx.measureText(badgeText).width) + 12;
    }

    const padX = Math.ceil(strokeWidth + (item.selfSend ? 8 : 3));
    const padY = Math.ceil(strokeWidth + (item.selfSend ? 5 : 3));
    const contentW = mainWidth + (badgeWidth ? badgeWidth + 5 : 0);
    const maxW = item.mode === 'scroll' ? contentW : Math.min(contentW, Math.max(120, this.width - 28));
    const spriteW = Math.max(8, Math.ceil(maxW + padX * 2));
    const spriteH = Math.ceil(fontSize * 1.28 + padY * 2);

    const off = document.createElement('canvas');
    off.width = Math.max(1, Math.round(spriteW * this.dpr));
    off.height = Math.max(1, Math.round(spriteH * this.dpr));
    const octx = off.getContext('2d');
    octx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);

    // Safe rounded-rect helper for WebKit compatibility
    const traceRoundRect = (c, x, y, w, h, r) => {
      const rr = Math.max(0, Math.min(r, w / 2, h / 2));
      c.beginPath();
      if (typeof c.roundRect === 'function') {
        c.roundRect(x, y, w, h, rr);
      } else {
        c.moveTo(x + rr, y);
        c.arcTo(x + w, y, x + w, y + h, rr);
        c.arcTo(x + w, y + h, x, y + h, rr);
        c.arcTo(x, y + h, x, y, rr);
        c.arcTo(x, y, x + w, y, rr);
        c.closePath();
      }
    };

    // Subtle highlight pill border for self-sent danmaku (canvas_danmaku `selfSend`)
    if (item.selfSend) {
      octx.save();
      octx.strokeStyle = 'rgba(255, 255, 255, 0.85)';
      octx.fillStyle = 'rgba(10, 132, 255, 0.22)';
      octx.lineWidth = 1.5;
      traceRoundRect(octx, 1, 1, spriteW - 2, spriteH - 2, 6);
      octx.fill();
      octx.stroke();
      octx.restore();
    }

    const baselineY = padY + Math.round(fontSize * 0.98);
    octx.font = this.getFontString(fontSize);
    octx.textBaseline = 'alphabetic';
    octx.lineJoin = 'round';

    const textMaxW = item.mode === 'scroll' ? undefined : Math.max(80, maxW - (badgeWidth ? badgeWidth + 5 : 0));

    if (strokeWidth > 0) {
      octx.lineWidth = strokeWidth * 2;
      octx.strokeStyle = 'rgba(0, 0, 0, 0.82)';
      octx.strokeText(item.text, padX, baselineY, textMaxW);
    } else {
      octx.shadowColor = 'rgba(0, 0, 0, 0.72)';
      octx.shadowBlur = 3;
      octx.shadowOffsetY = 1;
    }
    octx.fillStyle = fillColor;
    octx.fillText(item.text, padX, baselineY, textMaxW);

    // Kazumi / pakku duplicate counter badge (×N)
    if (badgeText) {
      octx.shadowBlur = 0;
      const bx = padX + Math.min(mainWidth, textMaxW || mainWidth) + 5;
      const bh = badgeFontSize + 5;
      const by = Math.max(2, baselineY - bh + 2);
      octx.fillStyle = 'rgba(10, 132, 255, 0.86)';
      traceRoundRect(octx, bx, by, badgeWidth, bh, bh / 2);
      octx.fill();
      octx.font = `700 ${badgeFontSize}px -apple-system, BlinkMacSystemFont, sans-serif`;
      octx.fillStyle = '#ffffff';
      octx.fillText(badgeText, bx + 6, by + badgeFontSize + 1);
    }

    item.sprite = off;
    item.spriteW = spriteW;
    item.spriteH = spriteH;
    item.width = spriteW;
  }

  rebuildActiveSprites() {
    for (const item of this.active) {
      this.buildSprite(item);
      if (item.mode !== 'scroll') {
        item.x = Math.max(8, (this.width - item.spriteW) / 2);
      }
    }
  }

  calcScrollSpeed(spriteWidth) {
    const duration = Math.max(2, Math.min(18, Number(this.config.duration || 8)));
    const rate = this.config.followSpeed ? Math.max(0.5, Math.min(3, this.video.playbackRate || 1)) : 1;
    return ((this.width + spriteWidth) / duration) * rate;
  }

  recomputeActiveSpeeds() {
    for (const item of this.active) {
      if (item.mode === 'scroll') {
        item.speed = this.calcScrollSpeed(item.spriteW);
      }
    }
  }

  pickTrack(mode, spriteWidth, speedPx) {
    const fontSize = this.getEffectiveFontSize();
    const lineHeight = Math.round(fontSize * Math.max(1.0, Math.min(2.4, Number(this.config.lineHeight || 1.4))));
    const topPad = 10;
    const bottomSafe = this.config.safeArea ? Math.max(60, Math.round(this.height * 0.14)) : 16;
    const maxUsable = Math.max(lineHeight, this.height - topPad - bottomSafe);
    const usableHeight = Math.max(lineHeight, maxUsable * Math.max(0.25, Math.min(1, Number(this.config.area || 0.75))));
    const maxTracks = Math.max(1, Math.floor(usableHeight / lineHeight));

    if (mode === 'scroll') {
      const gap = 26;
      for (let track = 0; track < maxTracks; track++) {
        let ok = true;
        for (const item of this.active) {
          if (item.mode !== 'scroll' || item.track !== track) continue;
          const tailX = item.x + item.width;
          if (tailX + gap > this.width) {
            ok = false;
            break;
          }
          // Catch-up collision check
          const remainingTime = tailX / item.speed;
          const newCatchup = this.width / speedPx;
          if (speedPx > item.speed && newCatchup < remainingTime) {
            ok = false;
            break;
          }
        }
        if (ok) return { track, y: topPad + track * lineHeight };
      }

      // Kazumi `massiveMode`: allow overlapping layers when tracks are full!
      if (this.config.massiveMode) {
        const track = Math.floor(Math.random() * maxTracks);
        return { track, y: topPad + track * lineHeight };
      }
      return null;
    }

    // Top or Bottom fixed track
    const used = new Set(this.active.filter((i) => i.mode === mode).map((i) => i.track));
    const fixedMax = Math.max(1, Math.min(6, maxTracks));
    for (let track = 0; track < fixedMax; track++) {
      if (!used.has(track)) {
        const y =
          mode === 'top'
            ? topPad + track * lineHeight
            : Math.max(topPad, this.height - bottomSafe - (track + 1) * lineHeight);
        return { track, y };
      }
    }
    if (this.config.massiveMode) {
      const track = Math.floor(Math.random() * fixedMax);
      const y =
        mode === 'top'
          ? topPad + track * lineHeight
          : Math.max(topPad, this.height - bottomSafe - (track + 1) * lineHeight);
      return { track, y };
    }
    return null;
  }

  spawn(comment) {
    const mode = comment.mode || 'scroll';
    if (mode === 'scroll' && this.config.hideScroll) return;
    if (mode === 'top' && this.config.hideTop) return;
    if (mode === 'bottom' && this.config.hideBottom) return;
    if (this.width < 120) return;

    const maxActive = this.config.massiveMode ? 140 : 88;
    if (this.active.length >= maxActive) return;

    const item = {
      text: comment.text,
      color: comment.color || '#ffffff',
      mode,
      count: comment.count || 1,
      selfSend: Boolean(comment.selfSend),
      sprite: null,
      spriteW: 0,
      spriteH: 0,
      width: 0,
      track: 0,
      x: 0,
      y: 0,
      speed: 0,
      ttl: Math.max(1, Math.min(12, Number(this.config.staticDuration || 4))),
    };

    this.buildSprite(item);
    const speedPx = mode === 'scroll' ? this.calcScrollSpeed(item.spriteW) : 0;
    const slot = this.pickTrack(mode, item.spriteW, speedPx);
    if (!slot) return;

    item.track = slot.track;
    item.y = slot.y;
    item.x = mode === 'scroll' ? this.width + 8 : Math.max(8, (this.width - item.spriteW) / 2);
    item.speed = speedPx;
    this.active.push(item);
  }

  step(dt) {
    if (!this.config.enabled || !this.width || !this.height) {
      this.clearCanvas();
      return false;
    }

    const playing = !this.video.paused && !this.video.ended;
    if (!playing) {
      this.renderOnce();
      return false;
    }

    const videoTime = (this.video.currentTime || 0) - this.config.offsetSec;

    // Catch up cursor if user jumped slightly backwards
    if (this.cursor > 0 && this.comments[this.cursor - 1]?.time > videoTime + 0.5) {
      this.resetForCurrentTime();
    }

    while (this.cursor < this.comments.length && this.comments[this.cursor].time <= videoTime) {
      const c = this.comments[this.cursor];
      if (videoTime - c.time <= 2.5) {
        this.spawn(c);
      }
      this.cursor++;
    }

    const nextActive = [];
    for (const item of this.active) {
      if (item.mode === 'scroll') {
        item.x -= item.speed * dt;
        if (item.x + item.spriteW > -12) nextActive.push(item);
      } else {
        item.ttl -= dt;
        if (item.ttl > 0) nextActive.push(item);
      }
    }
    this.active = nextActive;

    this.renderOnce();

    // Idle-pause check (Kazumi #591): stop RAF if no active items and no comments remain
    if (this.active.length === 0 && this.cursor >= this.comments.length) {
      return false;
    }
    return true;
  }

  getDebugState() {
    return {
      enabled: Boolean(this.config.enabled),
      width: this.width,
      height: this.height,
      dpr: this.dpr,
      rawCount: this.rawComments.length,
      totalComments: this.comments.length,
      activeCount: this.active.length,
      cursor: this.cursor,
      loopRunning: Boolean(this.rafId),
      videoPaused: Boolean(this.video?.paused),
      videoTime: Number(this.video?.currentTime || 0),
    };
  }

  renderOnce() {
    this.clearCanvas();
    if (!this.config.enabled || this.active.length === 0) return;

    const ctx = this.ctx;
    ctx.save();
    ctx.globalAlpha = Math.max(0.15, Math.min(1, Number(this.config.opacity ?? 0.85)));
    for (const item of this.active) {
      if (item.sprite) {
        ctx.drawImage(item.sprite, Math.round(item.x), Math.round(item.y), item.spriteW, item.spriteH);
      }
    }
    ctx.restore();
  }

  destroy() {
    this.destroyed = true;
    this.stopLoop();
    this.resizeObserver.disconnect();
    this.video.removeEventListener('seeked', this._onSeeked);
    this.video.removeEventListener('play', this._onPlay);
    this.video.removeEventListener('playing', this._onPlaying);
    this.video.removeEventListener('loadeddata', this._onLoadedData);
    this.video.removeEventListener('timeupdate', this._onTimeUpdate);
    this.video.removeEventListener('pause', this._onPause);
    this.video.removeEventListener('ended', this._onEnded);
    this.video.removeEventListener('ratechange', this._onRateChange);
    this.active = [];
    this.clearCanvas();
  }
}
