/**
 * Animer Screenshot Compositing Engine.
 *
 * Supports two modes:
 * - `clean`: Captures the raw video frame (or active WebGL Super-Resolution output
 *   via synchronous captureFrameToCanvas, zero letterbox bars).
 * - `composite`: Composites video/Super-Res frame + proportionally aligned Danmaku Canvas
 *   + rendered external subtitles (.ass/.srt/.vtt) onto an offscreen 2D Canvas.
 */

const MAX_SHOT_W = 3840;
const MAX_SHOT_H = 2160;

/**
 * Pure geometry calculator mapping stage display rects to output screenshot dimensions.
 */
export function computeScreenshotGeometry({
  videoWidth = 0,
  videoHeight = 0,
  stageWidth = 0,
  stageHeight = 0,
  superResOutputWidth = 0,
  superResOutputHeight = 0,
} = {}) {
  const vw = Math.max(0, Math.round(Number(videoWidth || 0)));
  const vh = Math.max(0, Math.round(Number(videoHeight || 0)));
  if (!vw || !vh) return null;

  const videoAspect = vw / vh;
  let outW = vw;
  let outH = vh;

  const srW = Math.round(Number(superResOutputWidth || 0));
  const srH = Math.round(Number(superResOutputHeight || 0));
  if (srW > vw && srH > vh) {
    outW = srW;
    outH = Math.max(2, Math.round(srW / videoAspect));
  }

  if (outW > MAX_SHOT_W || outH > MAX_SHOT_H) {
    const ratio = Math.min(MAX_SHOT_W / outW, MAX_SHOT_H / outH);
    outW = Math.max(2, Math.round(outW * ratio));
    outH = Math.max(2, Math.round(outH * ratio));
  }

  // Compute the fitted video rect inside stageEl (same math as object-fit: contain)
  const sw = Math.max(1, Number(stageWidth || outW));
  const sh = Math.max(1, Number(stageHeight || outH));
  const stageAspect = sw / sh;
  let fitW = sw;
  let fitH = sh;
  let fitLeft = 0;
  let fitTop = 0;

  if (stageAspect > videoAspect) {
    fitH = sh;
    fitW = sh * videoAspect;
    fitLeft = (sw - fitW) * 0.5;
    fitTop = 0;
  } else {
    fitW = sw;
    fitH = sw / videoAspect;
    fitLeft = 0;
    fitTop = (sh - fitH) * 0.5;
  }

  return {
    outWidth: outW,
    outHeight: outH,
    stageFit: {
      left: fitLeft,
      top: fitTop,
      width: fitW,
      height: fitH,
      stageWidth: sw,
      stageHeight: sh,
    },
  };
}

export function buildScreenshotFilename(animeTitle = 'Animer', episodeNumber = 1, currentTimeSec = 0, mode = 'composite') {
  const cleanTitle = String(animeTitle || 'Animer')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 48) || 'Animer';
  const ep = Number.isFinite(Number(episodeNumber)) ? `EP${String(Math.floor(Number(episodeNumber))).padStart(2, '0')}` : 'EP01';
  const sec = Math.max(0, Math.floor(Number(currentTimeSec || 0)));
  const mm = String(Math.floor(sec / 60)).padStart(2, '0');
  const ss = String(sec % 60).padStart(2, '0');
  const suffix = mode === 'clean' ? 'clean' : 'full';
  return `${cleanTitle}_${ep}_${mm}m${ss}s_${suffix}.png`;
}

function drawRoundedRect(ctx, x, y, w, h, r) {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

export function drawSubtitlesOnCanvas(ctx, { width, height, stageHeight = 540, cues = [], config = {} }) {
  if (!ctx || !Array.isArray(cues) || cues.length === 0) return 0;

  const refStageH = Math.max(240, Number(stageHeight || 540));
  const scale = height / refStageH;
  const baseFontSize = Math.max(14, Math.min(48, Number(config.fontSize || 24)));
  const fontSize = Math.max(16, Math.round(baseFontSize * scale));
  const lineHeight = Math.round(fontSize * 1.32);
  const bottomMargin = Math.round(height * (Math.max(2, Math.min(30, Number(config.bottomOffset ?? 7))) / 100));
  const topMargin = Math.round(height * 0.045);
  const bgOpacity = Math.max(0, Math.min(0.9, Number(config.bgOpacity ?? 0.45)));
  const defaultColor = config.color || '#ffffff';
  const respectAss = config.respectAssStyle !== false;

  const lanes = { top: [], middle: [], bottom: [] };
  for (const cue of cues) {
    const lane = cue.position === 'top' ? 'top' : cue.position === 'middle' ? 'middle' : 'bottom';
    const rawLines = String(cue.text || '')
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    for (const line of rawLines) {
      lanes[lane].push({
        text: line,
        color: respectAss && cue.color ? cue.color : defaultColor,
        bold: respectAss && Boolean(cue.bold),
        italic: respectAss && Boolean(cue.italic),
      });
    }
  }

  let drawn = 0;
  ctx.save();
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.lineJoin = 'round';

  const drawLaneLines = (items, anchorY, direction) => {
    items.forEach((item, idx) => {
      const stylePrefix = `${item.italic ? 'italic ' : ''}${item.bold ? '700 ' : '600 '}`;
      ctx.font = `${stylePrefix}${fontSize}px -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", sans-serif`;
      const y = anchorY + direction * idx * (lineHeight + Math.round(4 * scale));
      const metrics = ctx.measureText(item.text);
      const textW = Math.min(width * 0.92, metrics.width);
      const padX = Math.round(10 * scale);
      const padY = Math.round(4 * scale);

      if (bgOpacity > 0.01) {
        drawRoundedRect(
          ctx,
          width / 2 - textW / 2 - padX,
          y - lineHeight / 2 - padY / 2,
          textW + padX * 2,
          lineHeight + padY,
          Math.round(6 * scale)
        );
        ctx.fillStyle = `rgba(0, 0, 0, ${bgOpacity})`;
        ctx.fill();
      }

      ctx.lineWidth = Math.max(2, Math.round(fontSize * 0.14));
      ctx.strokeStyle = 'rgba(0, 0, 0, 0.88)';
      ctx.strokeText(item.text, width / 2, y, width * 0.92);
      ctx.fillStyle = item.color;
      ctx.fillText(item.text, width / 2, y, width * 0.92);
      drawn += 1;
    });
  };

  if (lanes.top.length) {
    drawLaneLines(lanes.top, topMargin + lineHeight / 2, 1);
  }
  if (lanes.middle.length) {
    const startY = height / 2 - ((lanes.middle.length - 1) * lineHeight) / 2;
    drawLaneLines(lanes.middle, startY, 1);
  }
  if (lanes.bottom.length) {
    const reversed = [...lanes.bottom].reverse();
    drawLaneLines(reversed, height - bottomMargin - lineHeight / 2, -1);
  }

  ctx.restore();
  return drawn;
}

export function renderScreenshotCanvas({
  video,
  superResEngine = null,
  danmakuCanvas = null,
  danmakuEnabled = false,
  subtitleEngine = null,
  stageEl = null,
  mode = 'composite',
}) {
  if (!video || video.readyState < 2 || !video.videoWidth || !video.videoHeight) {
    throw new Error('视频画面尚未加载完成，无法截图');
  }

  const stageRect = stageEl ? stageEl.getBoundingClientRect() : { width: video.videoWidth, height: video.videoHeight };
  const srActive = Boolean(superResEngine && superResEngine.isActive() && superResEngine.hasRenderedFrame);
  const geo = computeScreenshotGeometry({
    videoWidth: video.videoWidth,
    videoHeight: video.videoHeight,
    stageWidth: stageRect.width,
    stageHeight: stageRect.height,
    superResOutputWidth: srActive ? superResEngine.vpW : 0,
    superResOutputHeight: srActive ? superResEngine.vpH : 0,
  });
  if (!geo) throw new Error('无法计算视频画面尺寸');

  const outCanvas = document.createElement('canvas');
  outCanvas.width = geo.outWidth;
  outCanvas.height = geo.outHeight;
  const ctx = outCanvas.getContext('2d');
  if (!ctx) throw new Error('无法初始化 2D 截图画布');

  let usedSuperRes = false;
  if (srActive && typeof superResEngine.captureFrameToCanvas === 'function') {
    usedSuperRes = Boolean(superResEngine.captureFrameToCanvas(outCanvas));
  }
  if (!usedSuperRes) {
    ctx.drawImage(video, 0, 0, geo.outWidth, geo.outHeight);
  }

  let includedDanmaku = false;
  let includedSubtitles = false;

  if (mode === 'composite') {
    // Overlay Danmaku Canvas strictly cropped to the video's fitted rectangle inside stage
    if (danmakuEnabled && danmakuCanvas && danmakuCanvas.width > 0 && danmakuCanvas.height > 0) {
      const { stageFit } = geo;
      const dmkScaleX = danmakuCanvas.width / stageFit.stageWidth;
      const dmkScaleY = danmakuCanvas.height / stageFit.stageHeight;
      const sx = Math.max(0, Math.round(stageFit.left * dmkScaleX));
      const sy = Math.max(0, Math.round(stageFit.top * dmkScaleY));
      const sw = Math.min(danmakuCanvas.width - sx, Math.max(1, Math.round(stageFit.width * dmkScaleX)));
      const sh = Math.min(danmakuCanvas.height - sy, Math.max(1, Math.round(stageFit.height * dmkScaleY)));
      ctx.drawImage(danmakuCanvas, sx, sy, sw, sh, 0, 0, geo.outWidth, geo.outHeight);
      includedDanmaku = true;
    }

    // Overlay active external subtitles directly onto output canvas
    const subState = subtitleEngine?.getCurrentActiveCues?.();
    if (subState?.enabled && Array.isArray(subState.cues) && subState.cues.length > 0) {
      const drawn = drawSubtitlesOnCanvas(ctx, {
        width: geo.outWidth,
        height: geo.outHeight,
        stageHeight: geo.stageFit.height,
        cues: subState.cues,
        config: subState.config,
      });
      includedSubtitles = drawn > 0;
    }
  }

  return {
    canvas: outCanvas,
    width: geo.outWidth,
    height: geo.outHeight,
    mode,
    usedSuperRes,
    includedDanmaku,
    includedSubtitles,
  };
}

export function canvasToPngBlob(canvas) {
  return new Promise((resolve, reject) => {
    try {
      canvas.toBlob((blob) => {
        if (blob) resolve(blob);
        else reject(new Error('导出 PNG 图片失败（可能因跨域流限制）'));
      }, 'image/png');
    } catch (err) {
      reject(err);
    }
  });
}

export function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const result = String(reader.result || '');
      const idx = result.indexOf('base64,');
      resolve(idx >= 0 ? result.slice(idx + 7) : result);
    };
    reader.onerror = () => reject(new Error('读取 PNG 数据失败'));
    reader.readAsDataURL(blob);
  });
}
