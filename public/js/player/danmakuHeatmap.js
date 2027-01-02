/**
 * Danmaku High-Energy Heatmap Calculator & Event-Driven Canvas 2D Renderer.
 *
 * - Zero RAF loop: redraws only when danmaku data, video duration, size, or hover changes.
 * - Adaptive bucketing (default ~5s/bucket, clamped to 36..180 buckets).
 * - Robust 96th-percentile soft-knee normalization so a single opening spike
 *   does not flatten the rest of the episode's curve.
 */

const SMOOTH_KERNEL_R2 = [0.12, 0.22, 0.32, 0.22, 0.12];

export function computeDanmakuHeatmap(
  comments = [],
  durationSec = 0,
  {
    bucketSec = 5,
    minBuckets = 36,
    maxBuckets = 180,
    percentileCap = 0.96,
  } = {}
) {
  const dur = Number(durationSec);
  if (!Array.isArray(comments) || comments.length === 0 || !Number.isFinite(dur) || dur <= 5) {
    return {
      buckets: [],
      rawCounts: [],
      maxCount: 0,
      peakIndex: -1,
      peakSec: 0,
      bucketCount: 0,
      bucketSec: Number(bucketSec || 5),
      totalComments: 0,
    };
  }

  const targetStep = Math.max(1, Number(bucketSec || 5));
  const bucketCount = Math.max(
    minBuckets,
    Math.min(maxBuckets, Math.round(dur / targetStep))
  );
  const actualBucketSec = dur / bucketCount;
  const rawCounts = new Array(bucketCount).fill(0);
  let totalComments = 0;

  for (const c of comments) {
    const t = Number(c?.time);
    if (!Number.isFinite(t) || t < 0 || t > dur + 2) continue;
    const weight = Math.max(1, Math.min(50, Number(c?.count || 1) || 1));
    const idx = Math.min(bucketCount - 1, Math.max(0, Math.floor((t / dur) * bucketCount)));
    rawCounts[idx] += weight;
    totalComments += weight;
  }

  if (totalComments === 0) {
    return {
      buckets: [],
      rawCounts: [],
      maxCount: 0,
      peakIndex: -1,
      peakSec: 0,
      bucketCount: 0,
      bucketSec: actualBucketSec,
      totalComments: 0,
    };
  }

  // Smooth with radius-2 Gaussian-like kernel so spikes form a fluid waveform
  const smoothed = new Array(bucketCount).fill(0);
  let maxSmoothed = 0;
  let maxCount = 0;
  let peakIndex = 0;

  for (let i = 0; i < bucketCount; i++) {
    if (rawCounts[i] > maxCount) {
      maxCount = rawCounts[i];
      peakIndex = i;
    }
    let acc = 0;
    let wSum = 0;
    for (let k = -2; k <= 2; k++) {
      const j = i + k;
      if (j < 0 || j >= bucketCount) continue;
      const w = SMOOTH_KERNEL_R2[k + 2];
      acc += rawCounts[j] * w;
      wSum += w;
    }
    const val = wSum > 0 ? acc / wSum : rawCounts[i];
    smoothed[i] = val;
    if (val > maxSmoothed) maxSmoothed = val;
  }

  // Robust 96th-percentile normalization ceiling prevents extreme single-frame bursts from squashing the curve
  const nonZero = smoothed.filter((v) => v > 0).sort((a, b) => a - b);
  let normCeil = maxSmoothed;
  if (nonZero.length >= 8) {
    const pIdx = Math.min(nonZero.length - 1, Math.floor(nonZero.length * Math.max(0.75, Math.min(0.99, percentileCap))));
    const pVal = nonZero[pIdx];
    if (pVal > 0) {
      // Blend percentile with a fraction of absolute max so peaks still stand out cleanly
      normCeil = Math.max(pVal * 1.08, maxSmoothed * 0.35);
    }
  }
  if (normCeil <= 0) normCeil = 1;

  const buckets = smoothed.map((v) => {
    if (v <= 0) return 0;
    const linear = Math.min(1, v / normCeil);
    return Number(Math.pow(linear, 0.82).toFixed(4));
  });

  return {
    buckets,
    rawCounts,
    maxCount,
    peakIndex,
    peakSec: Number(((peakIndex + 0.5) * actualBucketSec).toFixed(1)),
    bucketCount,
    bucketSec: actualBucketSec,
    totalComments,
  };
}

export function createDanmakuHeatmapRenderer(canvasEl, { enabled = true } = {}) {
  let isEnabled = Boolean(enabled);
  let data = null;
  let hoverRatio = null;
  let destroyed = false;
  let width = 0;
  let height = 0;
  let dpr = 1;

  function syncCanvasVisibility() {
    if (!canvasEl) return;
    const hasData = Boolean(isEnabled && data && data.buckets.length > 0);
    canvasEl.classList.toggle('hidden', !hasData);
    canvasEl.parentElement?.classList.toggle('has-heatmap', hasData);
  }

  function resize() {
    if (!canvasEl || destroyed) return;
    const rect = canvasEl.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    dpr = Math.min(2, window.devicePixelRatio || 1);
    width = rect.width;
    height = rect.height;
    const targetW = Math.round(width * dpr);
    const targetH = Math.round(height * dpr);
    if (canvasEl.width !== targetW || canvasEl.height !== targetH) {
      canvasEl.width = targetW;
      canvasEl.height = targetH;
    }
  }

  function draw() {
    syncCanvasVisibility();
    if (!canvasEl || destroyed || !isEnabled || !data || data.buckets.length === 0) return;
    if (!width || !height) resize();
    if (!width || !height) return;

    const ctx = canvasEl.getContext('2d');
    if (!ctx) return;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);

    const buckets = data.buckets;
    const n = buckets.length;
    const padTop = 3;
    const baseY = height - 1;
    const usableH = Math.max(4, baseY - padTop);

    const pts = [];
    for (let i = 0; i < n; i++) {
      const x = n === 1 ? width / 2 : (i / (n - 1)) * width;
      const y = baseY - buckets[i] * usableH;
      pts.push({ x, y });
    }

    const traceCurve = () => {
      ctx.beginPath();
      ctx.moveTo(0, baseY);
      ctx.lineTo(pts[0].x, pts[0].y);
      for (let i = 1; i < pts.length; i++) {
        const prev = pts[i - 1];
        const cur = pts[i];
        const mx = (prev.x + cur.x) * 0.5;
        const my = (prev.y + cur.y) * 0.5;
        ctx.quadraticCurveTo(prev.x, prev.y, mx, my);
      }
      const last = pts[pts.length - 1];
      ctx.lineTo(last.x, last.y);
    };

    // Translucent area fill with warm high-energy peak tint
    traceCurve();
    ctx.lineTo(width, baseY);
    ctx.closePath();
    const fillGrad = ctx.createLinearGradient(0, padTop, 0, baseY);
    fillGrad.addColorStop(0, 'rgba(255, 159, 10, 0.44)');
    fillGrad.addColorStop(0.45, 'rgba(10, 132, 255, 0.34)');
    fillGrad.addColorStop(1, 'rgba(10, 132, 255, 0.03)');
    ctx.fillStyle = fillGrad;
    ctx.fill();

    // Crisp top waveform stroke
    traceCurve();
    const strokeGrad = ctx.createLinearGradient(0, padTop, 0, baseY);
    strokeGrad.addColorStop(0, 'rgba(255, 179, 64, 0.92)');
    strokeGrad.addColorStop(0.55, 'rgba(90, 180, 255, 0.78)');
    strokeGrad.addColorStop(1, 'rgba(90, 180, 255, 0.25)');
    ctx.strokeStyle = strokeGrad;
    ctx.lineWidth = 1.4;
    ctx.lineJoin = 'round';
    ctx.stroke();

    // Subtle vertical hover indicator dot on the curve
    if (hoverRatio !== null && Number.isFinite(hoverRatio)) {
      const clamped = Math.max(0, Math.min(1, hoverRatio));
      const idx = Math.min(n - 1, Math.max(0, Math.round(clamped * (n - 1))));
      const pt = pts[idx];
      if (pt) {
        ctx.save();
        ctx.beginPath();
        ctx.moveTo(pt.x, padTop);
        ctx.lineTo(pt.x, baseY);
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.26)';
        ctx.lineWidth = 1;
        ctx.stroke();

        ctx.beginPath();
        ctx.arc(pt.x, pt.y, 2.8, 0, Math.PI * 2);
        ctx.fillStyle = buckets[idx] >= 0.72 ? '#ffb340' : '#5eb2ff';
        ctx.fill();
        ctx.restore();
      }
    }
  }

  const resizeObserver =
    typeof ResizeObserver === 'function' && canvasEl
      ? new ResizeObserver(() => {
          resize();
          draw();
        })
      : null;
  if (resizeObserver && canvasEl) {
    resizeObserver.observe(canvasEl.parentElement || canvasEl);
  }

  function setData(comments, durationSec) {
    data = computeDanmakuHeatmap(comments, durationSec);
    if (data.buckets.length > 0 && !width) resize();
    draw();
    return data;
  }

  function setEnabled(nextEnabled) {
    isEnabled = Boolean(nextEnabled);
    draw();
  }

  function setHoverRatio(ratio) {
    const next = ratio === null || ratio === undefined ? null : Math.max(0, Math.min(1, Number(ratio)));
    if (next === hoverRatio) return;
    hoverRatio = next;
    draw();
  }

  function getDensityAtRatio(ratio) {
    if (!isEnabled || !data || !data.buckets.length) return null;
    const clamped = Math.max(0, Math.min(1, Number(ratio || 0)));
    const idx = Math.min(data.buckets.length - 1, Math.max(0, Math.floor(clamped * data.buckets.length)));
    return {
      intensity: data.buckets[idx] || 0,
      count: data.rawCounts[idx] || 0,
      isHighEnergy: (data.buckets[idx] || 0) >= 0.68 && (data.rawCounts[idx] || 0) >= 3,
    };
  }

  function clear() {
    data = null;
    hoverRatio = null;
    syncCanvasVisibility();
    if (canvasEl && width && height) {
      const ctx = canvasEl.getContext('2d');
      ctx?.clearRect(0, 0, canvasEl.width, canvasEl.height);
    }
  }

  function destroy() {
    destroyed = true;
    resizeObserver?.disconnect();
    data = null;
  }

  syncCanvasVisibility();

  return {
    setData,
    setEnabled,
    setHoverRatio,
    getDensityAtRatio,
    getData: () => data,
    clear,
    destroy,
  };
}
