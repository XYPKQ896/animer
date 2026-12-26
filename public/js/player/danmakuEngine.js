/**
 * High-FPS Retina Canvas Danmaku Renderer.
 * Supports scrolling, top-fixed, and bottom-fixed danmaku with track collision avoidance,
 * real-time opacity/fontSize/speed/area/offset adjustments, and crisp devicePixelRatio rendering.
 */
export class DanmakuEngine {
  constructor(canvas, video, initialConfig = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.video = video;

    this.config = {
      enabled: true,
      opacity: 0.85,
      fontSize: 22,
      speed: 1.0,
      area: 0.75,
      offsetSec: 0,
      hideTop: false,
      hideBottom: false,
      density: 1.0,
      ...initialConfig,
    };

    this.comments = [];
    this.cursor = 0;
    this.active = [];
    this.rafId = null;
    this.lastFrameTs = 0;
    this.width = 0;
    this.height = 0;
    this.dpr = window.devicePixelRatio || 1;
    this.destroyed = false;

    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(canvas);
    this.resize();

    this._onSeeked = () => this.resetForCurrentTime();
    this._onPlay = () => this.startLoop();
    this._onPause = () => this.renderOnce();
    video.addEventListener('seeked', this._onSeeked);
    video.addEventListener('play', this._onPlay);
    video.addEventListener('pause', this._onPause);

    this.startLoop();
  }

  resize() {
    const rect = this.canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    this.dpr = Math.min(2, window.devicePixelRatio || 1);
    this.width = rect.width;
    this.height = rect.height;
    this.canvas.width = Math.round(rect.width * this.dpr);
    this.canvas.height = Math.round(rect.height * this.dpr);
    this.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    this.renderOnce();
  }

  setComments(list = []) {
    this.comments = [...list].sort((a, b) => a.time - b.time);
    this.resetForCurrentTime();
  }

  updateConfig(patch = {}) {
    const offsetChanged = patch.offsetSec !== undefined && patch.offsetSec !== this.config.offsetSec;
    this.config = { ...this.config, ...patch };
    if (!this.config.enabled) {
      this.clearCanvas();
    } else if (offsetChanged) {
      this.resetForCurrentTime();
    } else {
      this.renderOnce();
    }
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
    if (this.rafId || this.destroyed) return;
    this.lastFrameTs = performance.now();
    const tick = (nowTs) => {
      if (this.destroyed) return;
      const dt = Math.min(0.06, Math.max(0, (nowTs - this.lastFrameTs) / 1000));
      this.lastFrameTs = nowTs;
      this.step(dt);
      this.rafId = requestAnimationFrame(tick);
    };
    this.rafId = requestAnimationFrame(tick);
  }

  measureText(text) {
    this.ctx.font = `600 ${this.config.fontSize}px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif`;
    return this.ctx.measureText(text).width;
  }

  pickTrack(mode, textWidth, speedPx) {
    const lineHeight = Math.round(this.config.fontSize * 1.38);
    const topPad = 14;
    const usableHeight = Math.max(lineHeight, (this.height - topPad * 2) * this.config.area);
    const maxTracks = Math.max(1, Math.floor(usableHeight / lineHeight));

    if (mode === 'scroll') {
      const gap = 28;
      for (let track = 0; track < maxTracks; track++) {
        let ok = true;
        for (const item of this.active) {
          if (item.mode !== 'scroll' || item.track !== track) continue;
          const tailX = item.x + item.width;
          if (tailX + gap > this.width) {
            ok = false;
            break;
          }
          // Check catch-up collision
          const remainingTime = tailX / item.speed;
          const newCatchup = this.width / speedPx;
          if (speedPx > item.speed && newCatchup < remainingTime) {
            ok = false;
            break;
          }
        }
        if (ok) return { track, y: topPad + track * lineHeight + this.config.fontSize };
      }
      // Mild overlap fallback if density allows
      if (this.active.length < maxTracks * 3 * this.config.density) {
        const track = Math.floor(Math.random() * maxTracks);
        return { track, y: topPad + track * lineHeight + this.config.fontSize };
      }
      return null;
    }

    // Top or Bottom fixed track
    const used = new Set(this.active.filter((i) => i.mode === mode).map((i) => i.track));
    const fixedMax = Math.max(1, Math.min(5, maxTracks));
    for (let track = 0; track < fixedMax; track++) {
      if (!used.has(track)) {
        const y =
          mode === 'top'
            ? topPad + track * lineHeight + this.config.fontSize
            : this.height - 56 - track * lineHeight;
        return { track, y };
      }
    }
    return null;
  }

  spawn(comment) {
    if (comment.mode === 'top' && this.config.hideTop) return;
    if (comment.mode === 'bottom' && this.config.hideBottom) return;
    if (this.width < 120) return;
    if (this.active.length >= 90) return;

    const textWidth = this.measureText(comment.text);
    const playbackRate = this.video.playbackRate || 1;
    const baseDuration = 7.8 / Math.max(0.4, this.config.speed);
    const speedPx = ((this.width + textWidth) / baseDuration) * Math.min(2, playbackRate);

    const slot = this.pickTrack(comment.mode, textWidth, speedPx);
    if (!slot) return;

    this.active.push({
      text: comment.text,
      color: comment.color || '#ffffff',
      mode: comment.mode || 'scroll',
      width: textWidth,
      track: slot.track,
      y: slot.y,
      x: comment.mode === 'scroll' ? this.width + 8 : Math.max(14, (this.width - Math.min(textWidth, this.width - 28)) / 2),
      speed: speedPx,
      ttl: 4.2,
    });
  }

  step(dt) {
    if (!this.config.enabled || !this.width || !this.height) {
      this.clearCanvas();
      return;
    }

    const playing = !this.video.paused && !this.video.ended;
    const videoTime = (this.video.currentTime || 0) - this.config.offsetSec;

    if (playing) {
      // Catch up cursor if user jumped slightly backwards
      if (this.cursor > 0 && this.comments[this.cursor - 1]?.time > videoTime + 0.5) {
        this.resetForCurrentTime();
      }

      while (this.cursor < this.comments.length && this.comments[this.cursor].time <= videoTime) {
        const c = this.comments[this.cursor];
        // Only spawn comments within a 1.5s window to avoid burst dumps after long pauses
        if (videoTime - c.time <= 1.5) {
          this.spawn(c);
        }
        this.cursor++;
      }

      const nextActive = [];
      for (const item of this.active) {
        if (item.mode === 'scroll') {
          item.x -= item.speed * dt;
          if (item.x + item.width > -12) nextActive.push(item);
        } else {
          item.ttl -= dt;
          if (item.ttl > 0) nextActive.push(item);
        }
      }
      this.active = nextActive;
    }

    this.renderOnce();
  }

  renderOnce() {
    this.clearCanvas();
    if (!this.config.enabled || this.active.length === 0) return;

    const ctx = this.ctx;
    ctx.save();
    ctx.globalAlpha = Math.max(0.15, Math.min(1, this.config.opacity));
    ctx.font = `600 ${this.config.fontSize}px -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", sans-serif`;
    ctx.textBaseline = 'alphabetic';
    ctx.lineJoin = 'round';
    ctx.lineWidth = Math.max(2.4, this.config.fontSize * 0.13);
    ctx.strokeStyle = 'rgba(0, 0, 0, 0.78)';

    const fixedMaxWidth = Math.max(120, this.width - 28);
    for (const item of this.active) {
      if (item.mode === 'scroll') {
        ctx.strokeText(item.text, item.x, item.y);
        ctx.fillStyle = item.color;
        ctx.fillText(item.text, item.x, item.y);
      } else {
        ctx.strokeText(item.text, item.x, item.y, fixedMaxWidth);
        ctx.fillStyle = item.color;
        ctx.fillText(item.text, item.x, item.y, fixedMaxWidth);
      }
    }
    ctx.restore();
  }

  destroy() {
    this.destroyed = true;
    if (this.rafId) cancelAnimationFrame(this.rafId);
    this.resizeObserver.disconnect();
    this.video.removeEventListener('seeked', this._onSeeked);
    this.video.removeEventListener('play', this._onPlay);
    this.video.removeEventListener('pause', this._onPause);
    this.clearCanvas();
  }
}
