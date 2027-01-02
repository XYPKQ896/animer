/**
 * Animer Real-Time GPU Super-Resolution Engine (WebGL2 / WebGL1).
 *
 * Zero-dependency, Apple Silicon Metal-accelerated (via ANGLE/WebGL2) multi-pass anime upscaler:
 * - `off`: Native hardware VideoToolbox <video> direct output (0% GPU overhead)
 * - `cas`: 1-Pass AMD FidelityFX Contrast Adaptive Sharpening + crisp upsampling
 * - `anime4k-fast`: 2-Pass Edge-Preserving Cel Denoise -> Sobel Edge-Directed Upscale + Anime4K Line Restore + CAS
 * - `anime4k-hq`: 3-Pass Cel Denoise -> 2x Anime4K ThinLines & Restore FBO -> Edge-Directed Upscale + Anti-Ringing CAS
 *
 * Syncs strictly to decoded video frames via `video.requestVideoFrameCallback` when available,
 * eliminating redundant 120Hz re-shading of 24fps anime frames while supporting instant paused updates
 * and 60fps interactive split-screen Before/After comparison.
 */

export const SUPER_RES_MODES = [
  {
    id: 'off',
    label: '关闭',
    shortLabel: '超分',
    desc: '原画直出 · 最低功耗',
  },
  {
    id: 'cas',
    label: '轻度锐化 (CAS)',
    shortLabel: 'CAS',
    desc: 'FidelityFX 自适应防振铃锐化 · 适合 1080p',
  },
  {
    id: 'anime4k-fast',
    label: 'Anime4K 均衡',
    shortLabel: 'A4K',
    desc: '边缘导向超分 + 线条修复 · 推荐 720p/1080p',
  },
  {
    id: 'anime4k-hq',
    label: 'Anime4K 极致',
    shortLabel: 'A4K+',
    desc: '三通道去噪 + 线条细化 · 适合 480p/720p 老番',
  },
];

export const SUPER_RES_MODE_MAP = Object.fromEntries(SUPER_RES_MODES.map((m) => [m.id, m]));

const PRECISION_HEADER = `
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif
`;

const VS_FULLSCREEN = `
attribute vec2 a_pos;
varying vec2 v_screenUv;
varying vec2 v_videoUv;
void main() {
  v_screenUv = a_pos * 0.5 + 0.5;
  v_videoUv = vec2(v_screenUv.x, 1.0 - v_screenUv.y);
  gl_Position = vec4(a_pos, 0.0, 1.0);
}
`;

const HELPER_FUNCS = `
float getLuma(vec3 rgb) {
  return dot(rgb, vec3(0.2126, 0.7152, 0.0722));
}

vec3 applyVivid(vec3 rgb, float enabled) {
  if (enabled < 0.5) return rgb;
  float luma = getLuma(rgb);
  vec3 sat = mix(vec3(luma), rgb, 1.09);
  // Gentle S-curve clarity without crushing shadows or clipping highlights
  vec3 curved = mix(sat, sat * sat * (3.0 - 2.0 * sat), 0.12);
  return clamp(curved, 0.0, 1.0);
}
`;

/**
 * Pass: Single-pass FidelityFX CAS + anti-ringing sharpening directly on raw video texture.
 */
const FS_CAS = `
${PRECISION_HEADER}
uniform sampler2D u_videoTex;
uniform vec2 u_texel;
uniform vec2 u_outSize;
uniform float u_strength;
uniform float u_vivid;
uniform float u_compareSplit;
varying vec2 v_screenUv;
varying vec2 v_videoUv;
${HELPER_FUNCS}

void main() {
  vec3 raw = texture2D(u_videoTex, v_videoUv).rgb;
  if (u_compareSplit >= 0.0 && v_screenUv.x < u_compareSplit) {
    float edgeDist = abs(v_screenUv.x - u_compareSplit) * u_outSize.x;
    vec3 splitCol = edgeDist < 1.2 ? mix(raw, vec3(1.0), 0.85) : raw;
    gl_FragColor = vec4(splitCol, 1.0);
    return;
  }

  vec3 a = texture2D(u_videoTex, v_videoUv + vec2(-u_texel.x, -u_texel.y)).rgb;
  vec3 b = texture2D(u_videoTex, v_videoUv + vec2(      0.0, -u_texel.y)).rgb;
  vec3 c = texture2D(u_videoTex, v_videoUv + vec2( u_texel.x, -u_texel.y)).rgb;
  vec3 d = texture2D(u_videoTex, v_videoUv + vec2(-u_texel.x,       0.0)).rgb;
  vec3 e = raw;
  vec3 f = texture2D(u_videoTex, v_videoUv + vec2( u_texel.x,       0.0)).rgb;
  vec3 g = texture2D(u_videoTex, v_videoUv + vec2(-u_texel.x,  u_texel.y)).rgb;
  vec3 h = texture2D(u_videoTex, v_videoUv + vec2(      0.0,  u_texel.y)).rgb;
  vec3 i = texture2D(u_videoTex, v_videoUv + vec2( u_texel.x,  u_texel.y)).rgb;

  vec3 mn = min(min(min(d, e), min(f, b)), h);
  vec3 mnAll = min(mn, min(min(a, c), min(g, i)));
  vec3 mnSum = mn + mnAll;

  vec3 mx = max(max(max(d, e), max(f, b)), h);
  vec3 mxAll = max(mx, max(max(a, c), max(g, i)));
  vec3 mxSum = mx + mxAll;

  vec3 rcpM = 1.0 / max(mxSum, vec3(1e-5));
  vec3 amp = sqrt(clamp(min(mnSum, 2.0 - mxSum) * rcpM, 0.0, 1.0));

  float peak = -1.0 / mix(9.0, 4.6, clamp(u_strength, 0.0, 1.0));
  vec3 w = amp * peak;
  vec3 outRgb = (b * w + d * w + f * w + h * w + e) / (1.0 + 4.0 * w);
  outRgb = clamp(outRgb, mnAll, mxAll);
  outRgb = applyVivid(outRgb, u_vivid);

  if (u_compareSplit >= 0.0) {
    float edgeDist = abs(v_screenUv.x - u_compareSplit) * u_outSize.x;
    if (edgeDist < 1.2) {
      outRgb = mix(outRgb, vec3(1.0), 0.85);
    }
  }

  gl_FragColor = vec4(outRgb, 1.0);
}
`;

/**
 * Pass 1 (FBO A): Edge-preserving bilateral cel-shading denoise on raw video texture.
 * Outputs upright image to FBO A.
 */
const FS_DENOISE = `
${PRECISION_HEADER}
uniform sampler2D u_videoTex;
uniform vec2 u_texel;
uniform float u_denoise;
varying vec2 v_videoUv;

void main() {
  vec3 c0 = texture2D(u_videoTex, v_videoUv).rgb;
  if (u_denoise <= 0.005) {
    gl_FragColor = vec4(c0, 1.0);
    return;
  }

  float sigmaColor = mix(0.025, 0.11, clamp(u_denoise, 0.0, 1.0));
  float invSigma2 = 1.0 / (2.0 * sigmaColor * sigmaColor);

  vec3 acc = c0 * 2.2;
  float wSum = 2.2;

  for (int dy = -1; dy <= 1; dy++) {
    for (int dx = -1; dx <= 1; dx++) {
      if (dx == 0 && dy == 0) continue;
      vec2 offset = vec2(float(dx), float(dy)) * u_texel;
      vec3 s = texture2D(u_videoTex, v_videoUv + offset).rgb;
      vec3 diff = s - c0;
      float dist2 = dot(diff, diff);
      float wSpatial = (dx == 0 || dy == 0) ? 1.0 : 0.68;
      float w = wSpatial * exp(-dist2 * invSigma2);
      acc += s * w;
      wSum += w;
    }
  }

  vec3 denoised = acc / wSum;
  vec3 outRgb = mix(c0, denoised, clamp(u_denoise * 1.15, 0.0, 1.0));
  gl_FragColor = vec4(outRgb, 1.0);
}
`;

/**
 * Pass 2 (FBO B, Anime4K HQ only): 2x intermediate Anime4K ThinLines & Edge Restoration pass.
 * Samples upright FBO A at v_screenUv and writes upright restored image into FBO B.
 */
const FS_THIN_RESTORE = `
${PRECISION_HEADER}
uniform sampler2D u_tex;
uniform vec2 u_texel;
uniform float u_strength;
varying vec2 v_screenUv;
${HELPER_FUNCS}

void main() {
  vec3 tl = texture2D(u_tex, v_screenUv + vec2(-u_texel.x, -u_texel.y)).rgb;
  vec3 tc = texture2D(u_tex, v_screenUv + vec2(      0.0, -u_texel.y)).rgb;
  vec3 tr = texture2D(u_tex, v_screenUv + vec2( u_texel.x, -u_texel.y)).rgb;
  vec3 ml = texture2D(u_tex, v_screenUv + vec2(-u_texel.x,       0.0)).rgb;
  vec3 mc = texture2D(u_tex, v_screenUv).rgb;
  vec3 mr = texture2D(u_tex, v_screenUv + vec2( u_texel.x,       0.0)).rgb;
  vec3 bl = texture2D(u_tex, v_screenUv + vec2(-u_texel.x,  u_texel.y)).rgb;
  vec3 bc = texture2D(u_tex, v_screenUv + vec2(      0.0,  u_texel.y)).rgb;
  vec3 br = texture2D(u_tex, v_screenUv + vec2( u_texel.x,  u_texel.y)).rgb;

  float lTL = getLuma(tl), lTC = getLuma(tc), lTR = getLuma(tr);
  float lML = getLuma(ml), lMC = getLuma(mc), lMR = getLuma(mr);
  float lBL = getLuma(bl), lBC = getLuma(bc), lBR = getLuma(br);

  float gx = (lTR + 2.0 * lMR + lBR) - (lTL + 2.0 * lML + lBL);
  float gy = (lBL + 2.0 * lBC + lBR) - (lTL + 2.0 * lTC + lTR);
  float grad = length(vec2(gx, gy));

  vec3 localMin = min(min(min(tl, tc), min(tr, ml)), min(mc, min(min(mr, bl), min(bc, br))));
  vec3 localMax = max(max(max(tl, tc), max(tr, ml)), max(mc, max(max(mr, bl), max(bc, br))));

  vec3 outRgb = mc;
  if (grad > 0.03) {
    vec2 n = vec2(gx, gy) / grad;
    vec2 t = vec2(-n.y, n.x);

    // Directional smoothing along edge tangent reduces diagonal stair-stepping
    vec3 tPos = texture2D(u_tex, v_screenUv + t * u_texel * 0.42).rgb;
    vec3 tNeg = texture2D(u_tex, v_screenUv - t * u_texel * 0.42).rgb;
    vec3 edgeSmooth = (mc * 2.0 + tPos + tNeg) * 0.25;

    // Orthogonal gradient push tightens bloated low-res anime ink lines
    vec3 nPos = texture2D(u_tex, v_screenUv + n * u_texel * 0.48).rgb;
    vec3 nNeg = texture2D(u_tex, v_screenUv - n * u_texel * 0.48).rgb;
    float lPos = getLuma(nPos);
    float lNeg = getLuma(nNeg);

    // Push toward darker stroke core when near ink lines, or crisp brighter side across edge
    vec3 target = (lPos < lNeg) ? nPos : nNeg;
    float edgeWeight = smoothstep(0.05, 0.38, grad) * mix(0.14, 0.42, clamp(u_strength, 0.0, 1.0));
    float darkBias = smoothstep(0.12, 0.88, 1.0 - lMC);
    outRgb = mix(edgeSmooth, target, edgeWeight * (0.45 + 0.55 * darkBias));
    outRgb = clamp(outRgb, localMin, localMax);
  }

  gl_FragColor = vec4(outRgb, 1.0);
}
`;

/**
 * Final Pass (Screen): Edge-directed anime upscale + dark-line restoration + FidelityFX CAS + anti-ringing + compare split.
 */
const FS_ANIME_UPSCALE = `
${PRECISION_HEADER}
uniform sampler2D u_tex;
uniform sampler2D u_rawVideoTex;
uniform vec2 u_texel;
uniform vec2 u_outSize;
uniform float u_strength;
uniform float u_vivid;
uniform float u_hqBoost;
uniform float u_compareSplit;
varying vec2 v_screenUv;
varying vec2 v_videoUv;
${HELPER_FUNCS}

void main() {
  if (u_compareSplit >= 0.0 && v_screenUv.x < u_compareSplit) {
    vec3 raw = texture2D(u_rawVideoTex, v_videoUv).rgb;
    float edgeDist = abs(v_screenUv.x - u_compareSplit) * u_outSize.x;
    vec3 splitCol = edgeDist < 1.2 ? mix(raw, vec3(1.0), 0.85) : raw;
    gl_FragColor = vec4(splitCol, 1.0);
    return;
  }

  vec3 tl = texture2D(u_tex, v_screenUv + vec2(-u_texel.x, -u_texel.y)).rgb;
  vec3 tc = texture2D(u_tex, v_screenUv + vec2(      0.0, -u_texel.y)).rgb;
  vec3 tr = texture2D(u_tex, v_screenUv + vec2( u_texel.x, -u_texel.y)).rgb;
  vec3 ml = texture2D(u_tex, v_screenUv + vec2(-u_texel.x,       0.0)).rgb;
  vec3 mc = texture2D(u_tex, v_screenUv).rgb;
  vec3 mr = texture2D(u_tex, v_screenUv + vec2( u_texel.x,       0.0)).rgb;
  vec3 bl = texture2D(u_tex, v_screenUv + vec2(-u_texel.x,  u_texel.y)).rgb;
  vec3 bc = texture2D(u_tex, v_screenUv + vec2(      0.0,  u_texel.y)).rgb;
  vec3 br = texture2D(u_tex, v_screenUv + vec2( u_texel.x,  u_texel.y)).rgb;

  float lTL = getLuma(tl), lTC = getLuma(tc), lTR = getLuma(tr);
  float lML = getLuma(ml), lMC = getLuma(mc), lMR = getLuma(mr);
  float lBL = getLuma(bl), lBC = getLuma(bc), lBR = getLuma(br);

  float gx = (lTR + 2.0 * lMR + lBR) - (lTL + 2.0 * lML + lBL);
  float gy = (lBL + 2.0 * lBC + lBR) - (lTL + 2.0 * lTC + lTR);
  float grad = length(vec2(gx, gy));

  vec3 crossMin = min(min(min(tc, bc), min(ml, mr)), mc);
  vec3 crossMax = max(max(max(tc, bc), max(ml, mr)), mc);
  vec3 localMin = min(crossMin, min(min(tl, tr), min(bl, br)));
  vec3 localMax = max(crossMax, max(max(tl, tr), max(bl, br)));

  vec3 base = mc;
  if (grad > 0.035) {
    vec2 n = vec2(gx, gy) / grad;
    vec2 t = vec2(-n.y, n.x);
    vec3 tA = texture2D(u_tex, v_screenUv + t * u_texel * 0.36).rgb;
    vec3 tB = texture2D(u_tex, v_screenUv - t * u_texel * 0.36).rgb;
    vec3 aa = (mc * 2.4 + tA + tB) / 4.4;
    float edgeMask = smoothstep(0.05, 0.36, grad);
    // Crisp dark ink-line restoration
    float lineStrength = mix(0.08, 0.28, clamp(u_strength, 0.0, 1.0)) * (1.0 + 0.25 * u_hqBoost);
    base = mix(aa, crossMin, edgeMask * lineStrength * (1.0 - lMC));
  }

  // FidelityFX CAS micro-contrast finish with local anti-ringing envelope
  vec3 mnSum = crossMin + localMin;
  vec3 mxSum = crossMax + localMax;
  vec3 amp = sqrt(clamp(min(mnSum, 2.0 - mxSum) / max(mxSum, vec3(1e-5)), 0.0, 1.0));
  float effStrength = clamp(u_strength * (1.0 + 0.14 * u_hqBoost), 0.0, 1.0);
  float peak = -1.0 / mix(8.5, 4.4, effStrength);
  vec3 w = amp * peak;
  vec3 sharpened = (tc * w + ml * w + mr * w + bc * w + base) / (1.0 + 4.0 * w);

  vec3 outRgb = clamp(sharpened, localMin, localMax);
  outRgb = applyVivid(outRgb, u_vivid);

  if (u_compareSplit >= 0.0) {
    float edgeDist = abs(v_screenUv.x - u_compareSplit) * u_outSize.x;
    if (edgeDist < 1.2) {
      outRgb = mix(outRgb, vec3(1.0), 0.85);
    }
  }

  gl_FragColor = vec4(outRgb, 1.0);
}
`;

export class SuperResEngine {
  constructor(canvas, video, initialConfig = {}, { onMetricsChange = null, onUnsupported = null } = {}) {
    this.canvas = canvas;
    this.video = video;
    this.onMetricsChange = onMetricsChange;
    this.onUnsupported = onUnsupported;

    this.config = {
      mode: 'off', // 'off' | 'cas' | 'anime4k-fast' | 'anime4k-hq'
      strength: 0.65,
      denoise: 0.35,
      vivid: false,
      ...initialConfig,
    };

    this.compareSplit = null; // null (off) or 0.05..0.95
    this.gl = null;
    this.backend = 'none';
    this.unsupported = false;
    this.programs = null;
    this.quadBuffer = null;
    this.videoTex = null;
    this.fboA = null;
    this.fboB = null;
    this.destroyed = false;

    this.stageWidth = 0;
    this.stageHeight = 0;
    this.dpr = Math.min(2, window.devicePixelRatio || 1);
    this.vpX = 0;
    this.vpY = 0;
    this.vpW = 0;
    this.vpH = 0;
    this.srcW = 0;
    this.srcH = 0;

    this.rvfcHandle = null;
    this.rafId = null;
    this.lastRenderedVideoTime = -1;
    this.hasRenderedFrame = false;
    this.emaRenderMs = 0;
    this.lastMetricsEmitTs = 0;

    this.resizeObserver = new ResizeObserver(() => {
      this.syncCanvasSize();
      if (this.isActive()) this.renderFrame(true);
    });
    this.resizeObserver.observe(canvas.parentElement || canvas);

    this._onContextLost = (e) => {
      e.preventDefault();
      this.stopLoop();
      this.canvas.classList.remove('active');
      this.canvas.classList.add('hidden');
      this.canvas.dataset.srStatus = 'context-lost';
    };
    this._onContextRestored = () => {
      this.gl = null;
      this.programs = null;
      this.fboA = null;
      this.fboB = null;
      this.videoTex = null;
      if (this.isActive()) {
        this.activate();
      }
    };
    canvas.addEventListener('webglcontextlost', this._onContextLost);
    canvas.addEventListener('webglcontextrestored', this._onContextRestored);

    this._onVideoFrameTrigger = () => {
      if (!this.isActive()) return;
      this.syncCanvasSize();
      this.renderFrame(true);
      this.startLoop();
    };
    this._onPlay = () => {
      if (this.isActive()) this.startLoop();
    };
    this._onPause = () => {
      this.stopLoop();
      if (this.isActive()) this.renderFrame(true);
    };

    video.addEventListener('loadeddata', this._onVideoFrameTrigger);
    video.addEventListener('loadedmetadata', this._onVideoFrameTrigger);
    video.addEventListener('seeked', this._onVideoFrameTrigger);
    video.addEventListener('playing', this._onPlay);
    video.addEventListener('play', this._onPlay);
    video.addEventListener('pause', this._onPause);
    video.addEventListener('ended', this._onPause);

    this.syncDomAttributes();
    if (this.config.mode !== 'off') {
      this.activate();
    }
  }

  isActive() {
    return !this.destroyed && !this.unsupported && this.config.mode !== 'off';
  }

  syncDomAttributes() {
    if (!this.canvas) return;
    this.canvas.dataset.srMode = this.config.mode;
    this.canvas.dataset.srBackend = this.backend;
    this.canvas.dataset.srStatus = this.unsupported
      ? 'unsupported'
      : this.config.mode === 'off'
        ? 'off'
        : this.hasRenderedFrame
          ? 'active'
          : 'initializing';
    if (this.srcW > 0 && this.srcH > 0) {
      this.canvas.dataset.srInput = `${this.srcW}x${this.srcH}`;
    }
    if (this.vpW > 0 && this.vpH > 0) {
      this.canvas.dataset.srOutput = `${this.vpW}x${this.vpH}`;
    }
  }

  compileShader(gl, type, source) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      const info = gl.getShaderInfoLog(shader) || 'Shader compile error';
      gl.deleteShader(shader);
      throw new Error(info);
    }
    return shader;
  }

  createProgram(gl, vsSrc, fsSrc, uniformNames) {
    const vs = this.compileShader(gl, gl.VERTEX_SHADER, vsSrc);
    const fs = this.compileShader(gl, gl.FRAGMENT_SHADER, fsSrc);
    const prog = gl.createProgram();
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      const info = gl.getProgramInfoLog(prog) || 'Program link error';
      gl.deleteProgram(prog);
      throw new Error(info);
    }
    const uniforms = {};
    for (const name of uniformNames) {
      uniforms[name] = gl.getUniformLocation(prog, name);
    }
    return {
      prog,
      aPos: gl.getAttribLocation(prog, 'a_pos'),
      uniforms,
    };
  }

  createTexture(gl) {
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    return tex;
  }

  ensureFbo(slotName, width, height) {
    const gl = this.gl;
    const w = Math.max(2, Math.round(width));
    const h = Math.max(2, Math.round(height));
    const existing = this[slotName];
    if (existing && existing.width === w && existing.height === h) {
      return existing;
    }
    if (existing) {
      gl.deleteFramebuffer(existing.fbo);
      gl.deleteTexture(existing.tex);
    }
    const tex = this.createTexture(gl);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    const fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    const next = { fbo, tex, width: w, height: h };
    this[slotName] = next;
    return next;
  }

  releaseFbos() {
    if (!this.gl) return;
    for (const slot of ['fboA', 'fboB']) {
      const f = this[slot];
      if (f) {
        this.gl.deleteFramebuffer(f.fbo);
        this.gl.deleteTexture(f.tex);
        this[slot] = null;
      }
    }
  }

  initGl() {
    if (this.gl) return true;
    const opts = {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      powerPreference: 'high-performance',
      preserveDrawingBuffer: false,
    };
    let gl = this.canvas.getContext('webgl2', opts);
    if (gl) {
      this.backend = 'webgl2';
    } else {
      gl = this.canvas.getContext('webgl', opts) || this.canvas.getContext('experimental-webgl', opts);
      this.backend = gl ? 'webgl1' : 'none';
    }
    if (!gl) {
      this.unsupported = true;
      this.syncDomAttributes();
      this.onUnsupported?.('当前环境不支持 WebGL GPU 加速，已保持原画播放');
      return false;
    }

    try {
      const programs = {
        cas: this.createProgram(gl, VS_FULLSCREEN, FS_CAS, [
          'u_videoTex',
          'u_texel',
          'u_outSize',
          'u_strength',
          'u_vivid',
          'u_compareSplit',
        ]),
        denoise: this.createProgram(gl, VS_FULLSCREEN, FS_DENOISE, ['u_videoTex', 'u_texel', 'u_denoise']),
        thinRestore: this.createProgram(gl, VS_FULLSCREEN, FS_THIN_RESTORE, ['u_tex', 'u_texel', 'u_strength']),
        animeUpscale: this.createProgram(gl, VS_FULLSCREEN, FS_ANIME_UPSCALE, [
          'u_tex',
          'u_rawVideoTex',
          'u_texel',
          'u_outSize',
          'u_strength',
          'u_vivid',
          'u_hqBoost',
          'u_compareSplit',
        ]),
      };

      const quad = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, quad);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);

      const videoTex = this.createTexture(gl);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);

      this.gl = gl;
      this.programs = programs;
      this.quadBuffer = quad;
      this.videoTex = videoTex;
      return true;
    } catch (err) {
      this.unsupported = true;
      this.backend = 'error';
      this.syncDomAttributes();
      this.onUnsupported?.(`GPU 着色器初始化失败：${err.message}`);
      return false;
    }
  }

  syncCanvasSize() {
    const parent = this.canvas.parentElement || this.canvas;
    const rect = parent.getBoundingClientRect();
    if (!rect.width || !rect.height) return;

    this.stageWidth = rect.width;
    this.stageHeight = rect.height;
    this.dpr = Math.min(2, window.devicePixelRatio || 1);

    let targetW = Math.round(rect.width * this.dpr);
    let targetH = Math.round(rect.height * this.dpr);
    // Cap backing buffer at 4K UHD (3840x2160) to protect VRAM on 5K/6K displays
    const maxW = 3840;
    const maxH = 2160;
    if (targetW > maxW || targetH > maxH) {
      const ratio = Math.min(maxW / targetW, maxH / targetH);
      targetW = Math.max(2, Math.round(targetW * ratio));
      targetH = Math.max(2, Math.round(targetH * ratio));
    }

    if (this.canvas.width !== targetW || this.canvas.height !== targetH) {
      this.canvas.width = targetW;
      this.canvas.height = targetH;
    }
    this.computeViewport();
  }

  computeViewport() {
    const cw = this.canvas.width || 0;
    const ch = this.canvas.height || 0;
    const vw = this.video.videoWidth || 0;
    const vh = this.video.videoHeight || 0;
    if (!cw || !ch || !vw || !vh) {
      this.vpX = 0;
      this.vpY = 0;
      this.vpW = cw;
      this.vpH = ch;
      return;
    }
    const videoAspect = vw / vh;
    const canvasAspect = cw / ch;
    if (canvasAspect > videoAspect) {
      this.vpH = ch;
      this.vpW = Math.max(2, Math.round(ch * videoAspect));
      this.vpX = Math.round((cw - this.vpW) * 0.5);
      this.vpY = 0;
    } else {
      this.vpW = cw;
      this.vpH = Math.max(2, Math.round(cw / videoAspect));
      this.vpX = 0;
      this.vpY = Math.round((ch - this.vpH) * 0.5);
    }
  }

  /**
   * Returns the fitted video display rect in CSS pixels relative to .video-stage
   * so split-screen comparison dividers align pixel-for-pixel with letterboxed video.
   */
  getVideoRectInStage() {
    const cw = this.canvas.width || 1;
    const ch = this.canvas.height || 1;
    const sw = this.stageWidth || this.canvas.clientWidth || 1;
    const sh = this.stageHeight || this.canvas.clientHeight || 1;
    if (!this.vpW || !this.vpH) {
      return { left: 0, top: 0, width: sw, height: sh };
    }
    const scaleX = sw / cw;
    const scaleY = sh / ch;
    return {
      left: this.vpX * scaleX,
      top: (ch - this.vpY - this.vpH) * scaleY,
      width: this.vpW * scaleX,
      height: this.vpH * scaleY,
    };
  }

  bindQuad(progEntry) {
    const gl = this.gl;
    gl.useProgram(progEntry.prog);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quadBuffer);
    gl.enableVertexAttribArray(progEntry.aPos);
    gl.vertexAttribPointer(progEntry.aPos, 2, gl.FLOAT, false, 0, 0);
  }

  renderFrame(force = false) {
    if (!this.isActive()) return false;
    if (!this.gl && !this.initGl()) return false;

    const video = this.video;
    if (video.readyState < 2 || !video.videoWidth || !video.videoHeight) {
      return false;
    }

    const curTime = Number(video.currentTime || 0);
    if (!force && curTime === this.lastRenderedVideoTime && this.hasRenderedFrame) {
      return false;
    }

    if (!this.canvas.width || !this.canvas.height) {
      this.syncCanvasSize();
    }
    const prevSrcW = this.srcW;
    const prevSrcH = this.srcH;
    this.srcW = video.videoWidth;
    this.srcH = video.videoHeight;
    if (prevSrcW !== this.srcW || prevSrcH !== this.srcH || !this.vpW || !this.vpH) {
      this.computeViewport();
    }

    const gl = this.gl;
    const t0 = performance.now();

    try {
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.videoTex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video);
    } catch {
      // Video surface unavailable or tainted; fall back safely without throwing
      return false;
    }

    const mode = this.config.mode;
    const strength = Math.max(0, Math.min(1, Number(this.config.strength ?? 0.65)));
    const denoise = Math.max(0, Math.min(1, Number(this.config.denoise ?? 0.35)));
    const vivid = this.config.vivid ? 1.0 : 0.0;
    const splitVal = typeof this.compareSplit === 'number' ? this.compareSplit : -1.0;

    if (mode === 'cas') {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, this.canvas.width, this.canvas.height);
      gl.clearColor(0, 0, 0, 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.viewport(this.vpX, this.vpY, this.vpW, this.vpH);

      const p = this.programs.cas;
      this.bindQuad(p);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.videoTex);
      gl.uniform1i(p.uniforms.u_videoTex, 0);
      gl.uniform2f(p.uniforms.u_texel, 1.0 / this.srcW, 1.0 / this.srcH);
      gl.uniform2f(p.uniforms.u_outSize, this.vpW, this.vpH);
      gl.uniform1f(p.uniforms.u_strength, strength);
      gl.uniform1f(p.uniforms.u_vivid, vivid);
      gl.uniform1f(p.uniforms.u_compareSplit, splitVal);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    } else {
      // Pass 1: Edge-preserving cel denoise -> FBO A (source resolution)
      const fboA = this.ensureFbo('fboA', this.srcW, this.srcH);
      gl.bindFramebuffer(gl.FRAMEBUFFER, fboA.fbo);
      gl.viewport(0, 0, fboA.width, fboA.height);
      const pDenoise = this.programs.denoise;
      this.bindQuad(pDenoise);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.videoTex);
      gl.uniform1i(pDenoise.uniforms.u_videoTex, 0);
      gl.uniform2f(pDenoise.uniforms.u_texel, 1.0 / this.srcW, 1.0 / this.srcH);
      gl.uniform1f(pDenoise.uniforms.u_denoise, mode === 'anime4k-hq' ? Math.min(1, denoise * 1.25) : denoise);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

      let inputTex = fboA.tex;
      let inputW = fboA.width;
      let inputH = fboA.height;

      // Pass 2 (Anime4K HQ): 2x intermediate ThinLines + Restore -> FBO B
      if (mode === 'anime4k-hq') {
        const midW = Math.min(this.vpW || this.srcW * 2, Math.min(3840, this.srcW * 2));
        const midH = Math.min(this.vpH || this.srcH * 2, Math.min(2160, this.srcH * 2));
        const fboB = this.ensureFbo('fboB', Math.max(this.srcW, midW), Math.max(this.srcH, midH));
        gl.bindFramebuffer(gl.FRAMEBUFFER, fboB.fbo);
        gl.viewport(0, 0, fboB.width, fboB.height);
        const pThin = this.programs.thinRestore;
        this.bindQuad(pThin);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, fboA.tex);
        gl.uniform1i(pThin.uniforms.u_tex, 0);
        gl.uniform2f(pThin.uniforms.u_texel, 1.0 / fboA.width, 1.0 / fboA.height);
        gl.uniform1f(pThin.uniforms.u_strength, strength);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

        inputTex = fboB.tex;
        inputW = fboB.width;
        inputH = fboB.height;
      }

      // Final Pass: Edge-directed anime upscale + dark-line restoration + CAS + compare -> Screen
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, this.canvas.width, this.canvas.height);
      gl.clearColor(0, 0, 0, 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.viewport(this.vpX, this.vpY, this.vpW, this.vpH);

      const pUp = this.programs.animeUpscale;
      this.bindQuad(pUp);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, inputTex);
      gl.uniform1i(pUp.uniforms.u_tex, 0);

      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, this.videoTex);
      gl.uniform1i(pUp.uniforms.u_rawVideoTex, 1);

      gl.uniform2f(pUp.uniforms.u_texel, 1.0 / inputW, 1.0 / inputH);
      gl.uniform2f(pUp.uniforms.u_outSize, this.vpW, this.vpH);
      gl.uniform1f(pUp.uniforms.u_strength, strength);
      gl.uniform1f(pUp.uniforms.u_vivid, vivid);
      gl.uniform1f(pUp.uniforms.u_hqBoost, mode === 'anime4k-hq' ? 1.0 : 0.0);
      gl.uniform1f(pUp.uniforms.u_compareSplit, splitVal);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }

    const dtMs = performance.now() - t0;
    this.emaRenderMs = this.emaRenderMs ? this.emaRenderMs * 0.85 + dtMs * 0.15 : dtMs;
    this.lastRenderedVideoTime = curTime;

    const firstFrame = !this.hasRenderedFrame;
    this.hasRenderedFrame = true;
    this.canvas.classList.remove('hidden');
    this.canvas.classList.add('active');
    this.syncDomAttributes();

    const nowTs = performance.now();
    if (firstFrame || prevSrcW !== this.srcW || prevSrcH !== this.srcH || nowTs - this.lastMetricsEmitTs > 1000) {
      this.lastMetricsEmitTs = nowTs;
      this.emitMetrics();
    }
    return true;
  }

  emitMetrics() {
    this.onMetricsChange?.(this.getDebugState());
  }

  startLoop() {
    if (!this.isActive() || this.video.paused || this.video.ended) return;
    if (this.rvfcHandle !== null || this.rafId !== null) return;

    // Prefer requestVideoFrameCallback so 24fps anime only shades 24 times/sec on 120Hz displays
    if (typeof this.video.requestVideoFrameCallback === 'function') {
      const onFrame = () => {
        this.rvfcHandle = null;
        if (!this.isActive()) return;
        this.renderFrame(true);
        if (!this.video.paused && !this.video.ended) {
          this.rvfcHandle = this.video.requestVideoFrameCallback(onFrame);
        }
      };
      this.rvfcHandle = this.video.requestVideoFrameCallback(onFrame);
      return;
    }

    const tick = () => {
      this.rafId = null;
      if (!this.isActive()) return;
      this.renderFrame(false);
      if (!this.video.paused && !this.video.ended) {
        this.rafId = requestAnimationFrame(tick);
      }
    };
    this.rafId = requestAnimationFrame(tick);
  }

  stopLoop() {
    if (this.rvfcHandle !== null && typeof this.video.cancelVideoFrameCallback === 'function') {
      try {
        this.video.cancelVideoFrameCallback(this.rvfcHandle);
      } catch {
        // ignore
      }
    }
    this.rvfcHandle = null;
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  activate() {
    if (this.destroyed || this.config.mode === 'off') return false;
    if (!this.initGl()) return false;
    this.syncCanvasSize();
    this.canvas.classList.remove('hidden');
    this.renderFrame(true);
    this.startLoop();
    this.syncDomAttributes();
    this.emitMetrics();
    return true;
  }

  deactivate() {
    this.stopLoop();
    this.hasRenderedFrame = false;
    this.lastRenderedVideoTime = -1;
    this.compareSplit = null;
    this.releaseFbos();
    this.canvas.classList.remove('active');
    this.canvas.classList.add('hidden');
    this.syncDomAttributes();
    this.emitMetrics();
  }

  setConfig(patch = {}) {
    const prevMode = this.config.mode;
    this.config = { ...this.config, ...patch };

    if (this.config.mode === 'off') {
      this.deactivate();
      return this.getDebugState();
    }

    if (prevMode === 'off' || !this.gl) {
      this.activate();
    } else {
      if (this.config.mode !== 'anime4k-hq' && this.fboB && this.gl) {
        this.gl.deleteFramebuffer(this.fboB.fbo);
        this.gl.deleteTexture(this.fboB.tex);
        this.fboB = null;
      }
      this.renderFrame(true);
      if (!this.video.paused && !this.video.ended) this.startLoop();
      this.syncDomAttributes();
      this.emitMetrics();
    }
    return this.getDebugState();
  }

  setCompareSplit(ratio) {
    if (ratio === null || ratio === undefined) {
      this.compareSplit = null;
    } else {
      this.compareSplit = Math.max(0.05, Math.min(0.95, Number(ratio)));
    }
    if (this.isActive()) {
      this.renderFrame(true);
    }
  }

  cycleMode() {
    const order = SUPER_RES_MODES.map((m) => m.id);
    const idx = order.indexOf(this.config.mode);
    const nextMode = order[(idx + 1) % order.length];
    this.setConfig({ mode: nextMode });
    return nextMode;
  }

  /**
   * Synchronously renders the current frame (without split-screen compare line)
   * and copies the cropped video viewport onto a 2D target canvas before WebGL clears
   * the backbuffer (preserveDrawingBuffer stays false for zero playback overhead).
   */
  captureFrameToCanvas(targetCanvas) {
    if (!this.isActive() || !this.gl || !targetCanvas) return false;
    const ctx2d = targetCanvas.getContext('2d');
    if (!ctx2d) return false;
    const prevSplit = this.compareSplit;
    this.compareSplit = null;
    try {
      const ok = this.renderFrame(true);
      if (!ok || !this.vpW || !this.vpH) return false;
      this.gl.finish();
      const srcY = Math.max(0, this.canvas.height - this.vpY - this.vpH);
      ctx2d.drawImage(
        this.canvas,
        this.vpX,
        srcY,
        this.vpW,
        this.vpH,
        0,
        0,
        targetCanvas.width,
        targetCanvas.height
      );
      return true;
    } catch {
      return false;
    } finally {
      this.compareSplit = prevSplit;
      if (prevSplit !== null) {
        this.renderFrame(true);
      }
    }
  }

  getDebugState() {
    return {
      mode: this.config.mode,
      active: this.isActive() && this.hasRenderedFrame,
      unsupported: this.unsupported,
      backend: this.backend,
      strength: this.config.strength,
      denoise: this.config.denoise,
      vivid: Boolean(this.config.vivid),
      compareSplit: this.compareSplit,
      inputWidth: this.srcW,
      inputHeight: this.srcH,
      outputWidth: this.vpW,
      outputHeight: this.vpH,
      renderMs: Number(this.emaRenderMs.toFixed(2)),
    };
  }

  destroy() {
    this.destroyed = true;
    this.stopLoop();
    this.resizeObserver.disconnect();
    this.canvas.removeEventListener('webglcontextlost', this._onContextLost);
    this.canvas.removeEventListener('webglcontextrestored', this._onContextRestored);
    this.video.removeEventListener('loadeddata', this._onVideoFrameTrigger);
    this.video.removeEventListener('loadedmetadata', this._onVideoFrameTrigger);
    this.video.removeEventListener('seeked', this._onVideoFrameTrigger);
    this.video.removeEventListener('playing', this._onPlay);
    this.video.removeEventListener('play', this._onPlay);
    this.video.removeEventListener('pause', this._onPause);
    this.video.removeEventListener('ended', this._onPause);

    if (this.gl) {
      this.releaseFbos();
      if (this.videoTex) this.gl.deleteTexture(this.videoTex);
      if (this.quadBuffer) this.gl.deleteBuffer(this.quadBuffer);
      if (this.programs) {
        for (const p of Object.values(this.programs)) {
          if (p?.prog) this.gl.deleteProgram(p.prog);
        }
      }
      this.gl = null;
      this.programs = null;
      this.videoTex = null;
      this.quadBuffer = null;
    }
    this.canvas.width = 0;
    this.canvas.height = 0;
    this.canvas.classList.remove('active');
    this.canvas.classList.add('hidden');
  }
}
