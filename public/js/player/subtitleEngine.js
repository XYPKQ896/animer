/**
 * Zero-dependency External Subtitle Parser & DOM Overlay Engine
 * Supports .ass / .ssa (SubStation Alpha), .srt (SubRip), and .vtt (WebVTT)
 * with automatic UTF-8 / UTF-16 / GB18030 encoding detection and XSS-safe rendering.
 */

function escapeHtml(str = '') {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Decodes raw subtitle bytes into a clean UTF-8 string.
 * Handles UTF-8 BOM, UTF-16LE/BE BOM, strict UTF-8, and GB18030/GBK fallback for Chinese fansubs.
 */
export function decodeSubtitleBuffer(buffer) {
  if (!buffer) return '';
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  if (bytes.length === 0) return '';

  // UTF-8 BOM (EF BB BF)
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return new TextDecoder('utf-8').decode(bytes.subarray(3));
  }
  // UTF-16LE BOM (FF FE)
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder('utf-16le').decode(bytes.subarray(2));
  }
  // UTF-16BE BOM (FE FF)
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    try {
      return new TextDecoder('utf-16be').decode(bytes.subarray(2));
    } catch {
      // manual byte-swap fallback
      const swapped = new Uint8Array(bytes.length - 2);
      for (let i = 0; i + 1 < swapped.length; i += 2) {
        swapped[i] = bytes[i + 3];
        swapped[i + 1] = bytes[i + 2];
      }
      return new TextDecoder('utf-16le').decode(swapped);
    }
  }

  // Strict UTF-8 first
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    // Fallback to GB18030 (superset of GBK / GB2312 used by many Chinese anime fansubs)
    try {
      return new TextDecoder('gb18030').decode(bytes);
    } catch {
      return new TextDecoder('utf-8').decode(bytes);
    }
  }
}

/**
 * Parses SRT / VTT / ASS timestamps into seconds:
 * - "00:01:23,456" -> 83.456
 * - "01:23.456" -> 83.456
 * - "0:01:23.45" (ASS centiseconds) -> 83.45
 */
export function parseTimestampToSec(raw = '') {
  const s = String(raw || '').trim().replace(',', '.');
  if (!s) return NaN;
  const parts = s.split(':');
  if (parts.length === 3) {
    const h = Number(parts[0]);
    const m = Number(parts[1]);
    const sec = Number(parts[2]);
    if (!Number.isFinite(h) || !Number.isFinite(m) || !Number.isFinite(sec)) return NaN;
    return h * 3600 + m * 60 + sec;
  }
  if (parts.length === 2) {
    const m = Number(parts[0]);
    const sec = Number(parts[1]);
    if (!Number.isFinite(m) || !Number.isFinite(sec)) return NaN;
    return m * 60 + sec;
  }
  return NaN;
}

/**
 * Converts ASS color notation (`&HAABBGGRR` or `&HBBGGRR&`) into lowercase `#rrggbb`.
 */
export function assColorToHex(raw = '') {
  const s = String(raw || '').trim().replace(/^&H/i, '').replace(/&$/, '');
  if (!/^[0-9a-f]{6,8}$/i.test(s)) return null;
  const bgr = s.length === 8 ? s.slice(2) : s;
  const bb = bgr.slice(0, 2);
  const gg = bgr.slice(2, 4);
  const rr = bgr.slice(4, 6);
  return `#${rr}${gg}${bb}`.toLowerCase();
}

function sanitizeColorCss(raw = '') {
  const s = String(raw || '').trim();
  if (/^#[0-9a-f]{3}([0-9a-f]{3})?$/i.test(s)) return s.toLowerCase();
  if (/^[a-z]{3,16}$/i.test(s)) return s.toLowerCase();
  return null;
}

/**
 * Sanitizes simple SRT/VTT inline tags (<i>, <b>, <u>, <font color="...">) while strictly
 * escaping all text content and stripping any unsafe HTML/scripts.
 */
function parseSimpleInlineMarkup(rawText = '') {
  const textLines = [];
  const htmlLines = [];

  for (const rawLine of String(rawText || '').split('\n')) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    // Extract safe style hints & strip all HTML/VTT tags cleanly
    let italic = false;
    let bold = false;
    let underline = false;
    let color = null;

    if (/<i\b[^>]*>/i.test(trimmed)) italic = true;
    if (/<b\b[^>]*>/i.test(trimmed)) bold = true;
    if (/<u\b[^>]*>/i.test(trimmed)) underline = true;
    const fontColorMatch = /<font\b[^>]*\bcolor=["']?([^"'\s>]+)["']?/i.exec(trimmed);
    if (fontColorMatch) color = sanitizeColorCss(fontColorMatch[1]);

    // Remove all tags (including any <script>, <img>, <v Speaker>, timestamps)
    const plain = trimmed
      .replace(/<script\b[\s\S]*?<\/script>/gi, '')
      .replace(/<style\b[\s\S]*?<\/style>/gi, '')
      .replace(/<[^>]+>/g, '')
      .replace(/&nbsp;/gi, ' ')
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>')
      .replace(/&amp;/gi, '&')
      .replace(/&quot;/gi, '"')
      .replace(/&#39;/gi, "'")
      .trim();

    if (!plain) continue;
    textLines.push(plain);

    const styles = [];
    if (italic) styles.push('font-style:italic');
    if (bold) styles.push('font-weight:700');
    if (underline) styles.push('text-decoration:underline');
    if (color) styles.push(`color:${color}`);
    const styleAttr = styles.length > 0 ? ` style="${styles.join(';')}"` : '';
    htmlLines.push(`<span class="sub-span"${styleAttr}>${escapeHtml(plain)}</span>`);
  }

  return {
    text: textLines.join('\n'),
    html: htmlLines.join('<br />'),
  };
}

export function parseSrtSubtitles(rawText = '') {
  const normalized = String(rawText || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const blocks = normalized.split(/\n{2,}/);
  const cues = [];

  for (const block of blocks) {
    const lines = block
      .split('\n')
      .map((l) => l.trimEnd())
      .filter((l) => l.trim() !== '');
    if (lines.length < 2) continue;

    let timeIdx = lines.findIndex((l) => l.includes('-->'));
    if (timeIdx < 0) continue;

    const timeLine = lines[timeIdx];
    const m = /^(\d{1,2}:\d{2}:\d{2}[.,]\d{1,3}|\d{1,2}:\d{2}[.,]\d{1,3})\s*-->\s*(\d{1,2}:\d{2}:\d{2}[.,]\d{1,3}|\d{1,2}:\d{2}[.,]\d{1,3})/.exec(
      timeLine.trim()
    );
    if (!m) continue;

    const start = parseTimestampToSec(m[1]);
    const end = parseTimestampToSec(m[2]);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;

    const body = lines.slice(timeIdx + 1).join('\n');
    const parsed = parseSimpleInlineMarkup(body);
    if (!parsed.text) continue;

    cues.push({
      id: `srt-${cues.length}`,
      start,
      end,
      text: parsed.text,
      html: parsed.html,
      position: 'bottom',
      color: null,
      bold: false,
      italic: false,
      style: 'Default',
    });
  }

  return cues.sort((a, b) => a.start - b.start || a.end - b.end);
}

export function parseVttSubtitles(rawText = '') {
  const normalized = String(rawText || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const blocks = normalized.split(/\n{2,}/);
  const cues = [];

  for (const block of blocks) {
    const trimmed = block.trim();
    if (!trimmed) continue;
    if (/^(WEBVTT|NOTE|STYLE|REGION)\b/i.test(trimmed)) continue;

    const lines = trimmed.split('\n');
    const timeIdx = lines.findIndex((l) => l.includes('-->'));
    if (timeIdx < 0) continue;

    const timeLine = lines[timeIdx].trim();
    const m = /^(\d{1,2}:\d{2}:\d{2}[.,]\d{1,3}|\d{1,2}:\d{2}[.,]\d{1,3})\s*-->\s*(\d{1,2}:\d{2}:\d{2}[.,]\d{1,3}|\d{1,2}:\d{2}[.,]\d{1,3})(.*)$/.exec(
      timeLine
    );
    if (!m) continue;

    const start = parseTimestampToSec(m[1]);
    const end = parseTimestampToSec(m[2]);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;

    const settingsPart = m[3] || '';
    let position = 'bottom';
    const lineMatch = /\bline:(\d+)%/i.exec(settingsPart);
    if (lineMatch) {
      const pct = Number(lineMatch[1]);
      if (pct <= 25) position = 'top';
      else if (pct <= 60) position = 'middle';
    }

    const body = lines.slice(timeIdx + 1).join('\n');
    const parsed = parseSimpleInlineMarkup(body);
    if (!parsed.text) continue;

    cues.push({
      id: `vtt-${cues.length}`,
      start,
      end,
      text: parsed.text,
      html: parsed.html,
      position,
      color: null,
      bold: false,
      italic: false,
      style: 'Default',
    });
  }

  return cues.sort((a, b) => a.start - b.start || a.end - b.end);
}

function assAlignmentToPosition(an) {
  const n = Number(an);
  if (n >= 7 && n <= 9) return 'top';
  if (n >= 4 && n <= 6) return 'middle';
  return 'bottom';
}

function parseAssDialogueText(rawAssText = '', baseStyle = {}) {
  let color = baseStyle.color || null;
  let bold = Boolean(baseStyle.bold);
  let italic = Boolean(baseStyle.italic);
  let underline = false;
  let strike = false;
  let position = baseStyle.position || 'bottom';
  let inDrawing = false;

  const segments = [];
  const tokenRe = /(\{[^}]*\})|([^{]+)/g;
  let m;

  while ((m = tokenRe.exec(String(rawAssText || ''))) !== null) {
    if (m[1]) {
      const tagBlock = m[1].slice(1, -1);
      // Detect vector drawing mode (\p1 .. \p9 vs \p0)
      const pMatches = [...tagBlock.matchAll(/\\p(\d+)/gi)];
      if (pMatches.length > 0) {
        const lastP = Number(pMatches[pMatches.length - 1][1]);
        inDrawing = lastP > 0;
      }

      const anMatch = /\\an([1-9])\b/.exec(tagBlock);
      if (anMatch) position = assAlignmentToPosition(Number(anMatch[1]));

      const colorMatch = /\\(?:1c|c)(&H[0-9a-f]{6,8}&?)/i.exec(tagBlock);
      if (colorMatch) {
        const parsedHex = assColorToHex(colorMatch[1]);
        if (parsedHex) color = parsedHex;
      }

      const bMatch = /\\b([01])\b/.exec(tagBlock);
      if (bMatch) bold = bMatch[1] === '1';

      const iMatch = /\\i([01])\b/.exec(tagBlock);
      if (iMatch) italic = iMatch[1] === '1';

      const uMatch = /\\u([01])\b/.exec(tagBlock);
      if (uMatch) underline = uMatch[1] === '1';

      const sMatch = /\\s([01])\b/.exec(tagBlock);
      if (sMatch) strike = sMatch[1] === '1';

      if (/\\r(?:\b|\\|$)/.test(tagBlock)) {
        color = baseStyle.color || null;
        bold = Boolean(baseStyle.bold);
        italic = Boolean(baseStyle.italic);
        underline = false;
        strike = false;
      }
    } else if (m[2] && !inDrawing) {
      const content = m[2].replace(/\\h/g, '\u00a0');
      const parts = content.split(/\\[Nn]/);
      for (let idx = 0; idx < parts.length; idx++) {
        if (idx > 0) segments.push({ newline: true });
        if (parts[idx]) {
          segments.push({
            text: parts[idx],
            color,
            bold,
            italic,
            underline,
            strike,
          });
        }
      }
    }
  }

  const plain = segments
    .map((s) => (s.newline ? '\n' : s.text))
    .join('')
    .trim();
  if (!plain) return null;

  const html = segments
    .map((s) => {
      if (s.newline) return '<br />';
      const styles = [];
      if (s.color) styles.push(`color:${s.color}`);
      if (s.bold) styles.push('font-weight:700');
      if (s.italic) styles.push('font-style:italic');
      if (s.underline && s.strike) styles.push('text-decoration:underline line-through');
      else if (s.underline) styles.push('text-decoration:underline');
      else if (s.strike) styles.push('text-decoration:line-through');
      const styleAttr = styles.length > 0 ? ` style="${styles.join(';')}"` : '';
      return `<span class="sub-span"${styleAttr}>${escapeHtml(s.text)}</span>`;
    })
    .join('');

  return {
    text: plain,
    html,
    position,
    color,
    bold,
    italic,
  };
}

export function parseAssSubtitles(rawText = '') {
  const normalized = String(rawText || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');

  let section = '';
  let styleFields = [];
  let eventFields = [];
  const stylesMap = new Map();
  const cues = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith(';')) continue;

    if (line.startsWith('[') && line.endsWith(']')) {
      section = line.slice(1, -1).trim().toLowerCase();
      continue;
    }

    if (section === 'v4+ styles' || section === 'v4 styles') {
      if (/^Format:/i.test(line)) {
        styleFields = line
          .slice(7)
          .split(',')
          .map((f) => f.trim().toLowerCase());
      } else if (/^Style:/i.test(line) && styleFields.length > 0) {
        const vals = line.slice(6).split(',').map((v) => v.trim());
        const get = (k) => {
          const i = styleFields.indexOf(k);
          return i >= 0 ? vals[i] || '' : '';
        };
        const name = get('name');
        if (name) {
          const primaryHex = assColorToHex(get('primarycolour'));
          const boldVal = Number(get('bold'));
          const italicVal = Number(get('italic'));
          const alignVal = Number(get('alignment') || 2);
          stylesMap.set(name, {
            color: primaryHex,
            bold: boldVal !== 0 && Number.isFinite(boldVal),
            italic: italicVal !== 0 && Number.isFinite(italicVal),
            position: assAlignmentToPosition(alignVal),
          });
        }
      }
      continue;
    }

    if (section === 'events') {
      if (/^Format:/i.test(line)) {
        eventFields = line
          .slice(7)
          .split(',')
          .map((f) => f.trim().toLowerCase());
      } else if (/^Dialogue:/i.test(line)) {
        const fields = eventFields.length > 0
          ? eventFields
          : ['layer', 'start', 'end', 'style', 'name', 'marginl', 'marginr', 'marginv', 'effect', 'text'];
        const payload = line.slice(9).trimStart();
        const cols = [];
        let cursor = 0;
        for (let i = 0; i < fields.length - 1; i++) {
          const comma = payload.indexOf(',', cursor);
          if (comma < 0) break;
          cols.push(payload.slice(cursor, comma).trim());
          cursor = comma + 1;
        }
        cols.push(payload.slice(cursor));

        const idxStart = fields.indexOf('start');
        const idxEnd = fields.indexOf('end');
        const idxStyle = fields.indexOf('style');
        const idxText = fields.indexOf('text');
        if (idxStart < 0 || idxEnd < 0 || idxText < 0) continue;

        const start = parseTimestampToSec(cols[idxStart]);
        const end = parseTimestampToSec(cols[idxEnd]);
        if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;

        const styleName = idxStyle >= 0 ? cols[idxStyle] || 'Default' : 'Default';
        const baseStyle = stylesMap.get(styleName) || {};
        const parsed = parseAssDialogueText(cols[idxText] || '', baseStyle);
        if (!parsed) continue;

        cues.push({
          id: `ass-${cues.length}`,
          start,
          end,
          text: parsed.text,
          html: parsed.html,
          position: parsed.position,
          color: parsed.color,
          bold: parsed.bold,
          italic: parsed.italic,
          style: styleName,
        });
      }
    }
  }

  return cues.sort((a, b) => a.start - b.start || a.end - b.end);
}

/**
 * Auto-detects subtitle format (.ass/.ssa, .vtt, .srt) and parses cues cleanly.
 */
export function parseSubtitleText(text = '', fileName = '') {
  const raw = String(text || '').replace(/^\uFEFF/, '');
  const ext = String(fileName || '')
    .split('.')
    .pop()
    ?.toLowerCase();

  const looksAss =
    ext === 'ass' ||
    ext === 'ssa' ||
    /\[Script Info\]/i.test(raw) ||
    /\[Events\]/i.test(raw) ||
    /^Dialogue:/im.test(raw);
  if (looksAss) {
    return { format: ext === 'ssa' ? 'ssa' : 'ass', cues: parseAssSubtitles(raw) };
  }

  const looksVtt = ext === 'vtt' || /^\s*WEBVTT\b/i.test(raw);
  if (looksVtt) {
    return { format: 'vtt', cues: parseVttSubtitles(raw) };
  }

  return { format: 'srt', cues: parseSrtSubtitles(raw) };
}

/**
 * Returns all cues active at `currentTimeSec - offsetSec`.
 */
export function getActiveSubtitleCues(cues = [], currentTimeSec = 0, offsetSec = 0) {
  if (!Array.isArray(cues) || cues.length === 0) return [];
  const t = Number(currentTimeSec || 0) - Number(offsetSec || 0);
  if (!Number.isFinite(t)) return [];

  const active = [];
  for (let i = 0; i < cues.length; i++) {
    const c = cues[i];
    if (c.start > t) break;
    if (c.end > t) active.push(c);
  }
  return active;
}

export class SubtitleEngine {
  constructor(overlayEl, videoEl, config = {}, callbacks = {}) {
    this.overlayEl = overlayEl;
    this.videoEl = videoEl;
    this.callbacks = callbacks;
    this.config = {
      enabled: config.enabled !== false,
      fontSize: Number(config.fontSize ?? 24),
      bottomOffset: Number(config.bottomOffset ?? 7),
      bgOpacity: Number(config.bgOpacity ?? 0.45),
      color: config.color || '#ffffff',
      respectAssStyle: config.respectAssStyle !== false,
      offsetSec: Number(config.offsetSec ?? 0),
    };

    this.tracks = [];
    this.activeTrackId = null;
    this.lastRenderSignature = '';
    this.rafId = null;
    this.lastTickTs = 0;
    this.destroyed = false;

    this._onUpdate = () => this.render(false);
    this._onPlay = () => {
      this.render(true);
      this._syncLoop();
    };
    this._onPause = () => {
      this._stopLoop();
      this.render(true);
    };

    if (this.videoEl) {
      this.videoEl.addEventListener('timeupdate', this._onUpdate);
      this.videoEl.addEventListener('seeked', this._onUpdate);
      this.videoEl.addEventListener('play', this._onPlay);
      this.videoEl.addEventListener('pause', this._onPause);
      this.videoEl.addEventListener('ratechange', this._onUpdate);
    }

    this._applyCssVars();
  }

  _applyCssVars() {
    if (!this.overlayEl) return;
    this.overlayEl.style.setProperty('--sub-font-size', `${Math.max(14, Math.min(48, this.config.fontSize))}px`);
    this.overlayEl.style.setProperty('--sub-bottom-offset', `${Math.max(2, Math.min(30, this.config.bottomOffset))}%`);
    this.overlayEl.style.setProperty('--sub-bg-opacity', String(Math.max(0, Math.min(0.9, this.config.bgOpacity))));
    this.overlayEl.style.setProperty('--sub-color', this.config.color || '#ffffff');
  }

  _stopLoop() {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  _syncLoop() {
    const active = this.getActiveTrack();
    const shouldRun =
      !this.destroyed &&
      this.config.enabled &&
      Boolean(active && active.cues.length > 0) &&
      Boolean(this.videoEl && !this.videoEl.paused && !this.videoEl.ended);

    if (!shouldRun) {
      this._stopLoop();
      return;
    }
    if (this.rafId !== null) return;

    const tick = (ts) => {
      if (this.destroyed || !this.config.enabled || !this.videoEl || this.videoEl.paused || this.videoEl.ended) {
        this.rafId = null;
        return;
      }
      this.rafId = requestAnimationFrame(tick);
      if (ts - this.lastTickTs < 50) return;
      this.lastTickTs = ts;
      this.render(false);
    };
    this.rafId = requestAnimationFrame(tick);
  }

  addTrack({ name = '外挂字幕', format = 'srt', cues = [], rawText = '' }) {
    const id = `sub-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const track = {
      id,
      name: String(name || '外挂字幕'),
      format: String(format || 'srt'),
      cues: Array.isArray(cues) ? cues : [],
      rawText: String(rawText || ''),
    };
    this.tracks.push(track);
    this.activeTrackId = id;
    this.config.enabled = true;
    this.lastRenderSignature = '';
    this.render(true);
    this._syncLoop();
    this.callbacks.onChange?.(this.getDebugState());
    return track;
  }

  selectTrack(trackId) {
    if (!trackId) {
      this.activeTrackId = null;
    } else if (this.tracks.some((t) => t.id === trackId)) {
      this.activeTrackId = trackId;
      this.config.enabled = true;
    }
    this.lastRenderSignature = '';
    this.render(true);
    this._syncLoop();
    this.callbacks.onChange?.(this.getDebugState());
  }

  removeTrack(trackId) {
    this.tracks = this.tracks.filter((t) => t.id !== trackId);
    if (this.activeTrackId === trackId) {
      this.activeTrackId = this.tracks[0]?.id || null;
    }
    this.lastRenderSignature = '';
    this.render(true);
    this._syncLoop();
    this.callbacks.onChange?.(this.getDebugState());
  }

  clearTracks() {
    this.tracks = [];
    this.activeTrackId = null;
    this.lastRenderSignature = '';
    this.render(true);
    this._stopLoop();
    this.callbacks.onChange?.(this.getDebugState());
  }

  getTracks() {
    return this.tracks;
  }

  getActiveTrack() {
    if (!this.activeTrackId) return null;
    return this.tracks.find((t) => t.id === this.activeTrackId) || null;
  }

  setOffset(sec) {
    const val = Number(sec);
    this.config.offsetSec = Number.isFinite(val) ? Number(val.toFixed(2)) : 0;
    this.lastRenderSignature = '';
    this.render(true);
    this.callbacks.onChange?.(this.getDebugState());
  }

  updateConfig(patch = {}) {
    Object.assign(this.config, patch);
    this._applyCssVars();
    this.lastRenderSignature = '';
    this.render(true);
    this._syncLoop();
    this.callbacks.onChange?.(this.getDebugState());
  }

  render(force = false) {
    if (!this.overlayEl || this.destroyed) return;
    const track = this.getActiveTrack();
    if (!this.config.enabled || !track || track.cues.length === 0) {
      if (this.lastRenderSignature !== 'EMPTY') {
        this.overlayEl.innerHTML = '';
        this.lastRenderSignature = 'EMPTY';
      }
      return;
    }

    const curTime = Number(this.videoEl?.currentTime || 0);
    const active = getActiveSubtitleCues(track.cues, curTime, this.config.offsetSec);
    const sig = active.map((c) => c.id).join('|') + (this.config.respectAssStyle ? ':s1' : ':s0');
    if (!force && sig === this.lastRenderSignature) return;
    this.lastRenderSignature = sig;

    if (active.length === 0) {
      this.overlayEl.innerHTML = '';
      return;
    }

    const lanes = { top: [], middle: [], bottom: [] };
    for (const cue of active) {
      const laneKey = cue.position === 'top' ? 'top' : cue.position === 'middle' ? 'middle' : 'bottom';
      const inner = this.config.respectAssStyle
        ? cue.html
        : escapeHtml(cue.text).replace(/\n/g, '<br />');
      lanes[laneKey].push(`<div class="sub-cue"><div class="sub-line">${inner}</div></div>`);
    }

    const parts = [];
    if (lanes.top.length) parts.push(`<div class="sub-lane sub-lane-top">${lanes.top.join('')}</div>`);
    if (lanes.middle.length) parts.push(`<div class="sub-lane sub-lane-middle">${lanes.middle.join('')}</div>`);
    if (lanes.bottom.length) parts.push(`<div class="sub-lane sub-lane-bottom">${lanes.bottom.join('')}</div>`);
    this.overlayEl.innerHTML = parts.join('');
  }

  getCurrentActiveCues() {
    const track = this.getActiveTrack();
    if (!this.config.enabled || !track || track.cues.length === 0) {
      return { enabled: false, cues: [], config: { ...this.config } };
    }
    const curTime = Number(this.videoEl?.currentTime || 0);
    const cues = getActiveSubtitleCues(track.cues, curTime, this.config.offsetSec);
    return {
      enabled: true,
      cues,
      config: { ...this.config },
    };
  }

  getDebugState() {
    const active = this.getActiveTrack();
    return {
      enabled: this.config.enabled,
      trackCount: this.tracks.length,
      activeTrackId: this.activeTrackId,
      activeTrackName: active?.name || '',
      activeCueCount: active?.cues?.length || 0,
      format: active?.format || '',
      offsetSec: this.config.offsetSec,
      config: { ...this.config },
    };
  }

  destroy() {
    this.destroyed = true;
    this._stopLoop();
    if (this.videoEl) {
      this.videoEl.removeEventListener('timeupdate', this._onUpdate);
      this.videoEl.removeEventListener('seeked', this._onUpdate);
      this.videoEl.removeEventListener('play', this._onPlay);
      this.videoEl.removeEventListener('pause', this._onPause);
      this.videoEl.removeEventListener('ratechange', this._onUpdate);
    }
    if (this.overlayEl) {
      this.overlayEl.innerHTML = '';
    }
  }
}
