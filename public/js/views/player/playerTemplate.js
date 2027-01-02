import { api, escapeHtml } from '../../api.js';
import { icon } from '../../components/icons.js';
import { AUDIO_EQ_BANDS, AUDIO_PRESETS, AUDIO_PRESET_MAP } from '../../player/audioEngine.js';
import { SUPER_RES_MODES, SUPER_RES_MODE_MAP } from '../../player/superResEngine.js';

export const SPEED_OPTIONS = [0.5, 0.75, 1.0, 1.25, 1.5, 1.75, 2.0];

export const FAV_STATUS_LABEL = {
  watching: '在看',
  plan: '想看',
  completed: '看过',
  dropped: '搁置',
};

export function extractAliasesFromInfobox(infobox = []) {
  if (!Array.isArray(infobox)) return [];
  const out = [];
  const seen = new Set();
  for (const row of infobox) {
    const key = String(row?.key || '').trim();
    if (!/(别名|中文名|^alias$)/i.test(key)) continue;
    const parts = String(row?.value || '').split(/[\/、|,，\n]+/);
    for (const part of parts) {
      const clean = part.trim();
      if (clean.length < 2 || clean.length > 36) continue;
      const low = clean.toLowerCase();
      if (seen.has(low)) continue;
      seen.add(low);
      out.push(clean);
      if (out.length >= 6) return out;
    }
  }
  return out;
}

export function getDanmakuSourceShortLabel(src) {
  if (src === 'bilibili') return 'B站';
  if (src === 'animeko') return 'Animeko 公益库';
  if (src === 'tencent') return '腾讯视频';
  if (src === 'iqiyi') return '爱奇艺';
  if (src === 'gamer') return '巴哈姆特';
  if (src === 'dandanplay') return '弹弹play';
  if (src === 'local-xml') return '本地XML';
  if (src === 'demo') return '演示';
  return '';
}

export function makeRouteKey(sourceId, candidateId, routeName) {
  return `${sourceId || ''}::${candidateId || ''}::${routeName || ''}`;
}

export function createInitialConfigs(settings = {}) {
  const playbackPrefs = {
    autoPlayNext: settings.autoPlayNext !== false,
    autoFailoverEnabled: settings.autoSourceFailover !== false,
    autoTrackFavorites: settings.autoTrackFavorites !== false,
    skipOpSeconds: Number(settings.skipOpSeconds || 85),
    showSkipOpPill: settings.showSkipOpPill !== false,
    autoSkipEdSeconds: Math.max(0, Math.min(240, Number(settings.autoSkipEdSeconds || 0))),
    screenshotMode: settings.screenshotMode === 'clean' ? 'clean' : 'composite',
    screenshotSaveToDisk: Boolean(settings.screenshotSaveToDisk),
    currentPlaybackRate: Math.max(0.5, Math.min(2.0, Number(settings.playerPlaybackRate ?? 1.0) || 1.0)),
    initialVolume: Math.max(0, Math.min(1, Number(settings.playerVolume ?? 0.9))),
    initialMuted: Boolean(settings.playerMuted),
    danmakuSearchHistory: Array.isArray(settings.danmakuSearchHistory) ? [...settings.danmakuSearchHistory] : [],
  };

  const dmkConfig = {
    enabled: settings.danmakuEnabled !== false,
    opacity: Number(settings.danmakuOpacity ?? 0.85),
    fontSize: Number(settings.danmakuFontSize ?? 22),
    fontWeight: Number(settings.danmakuFontWeight ?? 600),
    strokeWidth: Number(settings.danmakuStrokeWidth ?? 1.5),
    lineHeight: Number(settings.danmakuLineHeight ?? 1.4),
    duration: Number(settings.danmakuDuration ?? 8.0),
    staticDuration: Number(settings.danmakuStaticDuration ?? 4.0),
    area: Number(settings.danmakuArea ?? 0.75),
    safeArea: settings.danmakuSafeArea !== false,
    massiveMode: Boolean(settings.danmakuMassiveMode),
    hideScroll: Boolean(settings.danmakuHideScroll),
    hideTop: Boolean(settings.danmakuHideTop),
    hideBottom: Boolean(settings.danmakuHideBottom),
    disableColor: Boolean(settings.danmakuDisableColor),
    followSpeed: settings.danmakuFollowSpeed !== false,
    autoScaleFont: Boolean(settings.danmakuAutoScaleFont),
    merge: settings.danmakuMerge !== false,
    mergeWindowSec: Number(settings.danmakuMergeWindowSec ?? 15),
    heatmapEnabled: settings.danmakuHeatmapEnabled !== false,
    sourceBilibili: settings.danmakuSourceBilibili !== false,
    sourceAnimeko: settings.danmakuSourceAnimeko !== false,
    sourceTencent: settings.danmakuSourceTencent !== false,
    sourceIqiyi: settings.danmakuSourceIqiyi !== false,
    sourceGamer: settings.danmakuSourceGamer !== false,
    sourceDandan: settings.danmakuSourceDandan !== false,
    sourceOther: settings.danmakuSourceOther !== false,
    shieldRules: Array.isArray(settings.danmakuShieldRules) ? [...settings.danmakuShieldRules] : [],
    offsetSec: 0,
  };

  const srConfig = {
    mode: SUPER_RES_MODE_MAP[settings.superResMode] ? settings.superResMode : 'off',
    strength: Number(settings.superResStrength ?? 0.65),
    denoise: Number(settings.superResDenoise ?? 0.35),
    vivid: Boolean(settings.superResVivid),
  };

  const initialAudioMode = AUDIO_PRESET_MAP[settings.audioMode] ? settings.audioMode : 'anime';
  const initialAudioPreset = AUDIO_PRESET_MAP[initialAudioMode];
  const audioConfig = {
    mode: initialAudioMode,
    boost: Math.max(1.0, Math.min(2.0, Number(settings.audioBoost ?? 1.0) || 1.0)),
    loudnessNorm:
      settings.audioLoudnessNorm !== undefined
        ? Boolean(settings.audioLoudnessNorm)
        : Boolean(initialAudioPreset.loudnessNorm),
    clarity: Math.max(0, Math.min(1, Number(settings.audioClarity ?? initialAudioPreset.clarity))),
    spatial: Math.max(0, Math.min(1, Number(settings.audioSpatial ?? initialAudioPreset.spatial))),
    eqGains:
      Array.isArray(settings.audioEqGains) && settings.audioEqGains.length === 5
        ? settings.audioEqGains.map((v) => Number(Math.max(-6, Math.min(6, Number(v) || 0)).toFixed(1)))
        : [...initialAudioPreset.eq],
    eqCustomized: Boolean(settings.audioEqCustomized),
  };

  const subConfig = {
    enabled: settings.subtitleEnabled !== false,
    fontSize: Math.max(16, Math.min(44, Number(settings.subtitleFontSize ?? 24) || 24)),
    bottomOffset: Math.max(2, Math.min(25, Number(settings.subtitleBottomOffset ?? 7) || 7)),
    bgOpacity: Math.max(0, Math.min(0.85, Number(settings.subtitleBgOpacity ?? 0.45))),
    color: /^#[0-9a-f]{6}$/i.test(String(settings.subtitleColor || '')) ? String(settings.subtitleColor).toLowerCase() : '#ffffff',
    respectAssStyle: settings.subtitleRespectAssStyle !== false,
    offsetSec: 0,
  };

  return { dmkConfig, srConfig, audioConfig, subConfig, playbackPrefs };
}

export async function resolveInitialPlaySession(app, params = {}) {
  const animeId = String(params.id || '');
  const initialEpNum = Number(params.ep || 1);
  const preferredSourceId = params.sourceId || '';
  const preferredRouteName = params.routeName || '';

  let session = app.state.activePlaySession;
  if (session && String(session.anime?.id) === animeId) {
    return session;
  }

  const preview = api.getSubjectPreview(animeId);
  const previewTitle = preview?.titleCn || preview?.title || '';
  const [anime, preMatchRes] = await Promise.all([
    api.getSubject(animeId),
    previewTitle
      ? api
          .smartMatchSources({
            animeId,
            titleCn: preview?.titleCn || '',
            title: preview?.title || '',
            airDate: preview?.airDate || '',
          })
          .catch(() => null)
      : Promise.resolve(null),
  ]);
  const displayTitle = anime.titleCn || anime.title || `番剧 #${animeId}`;
  const aliases = extractAliasesFromInfobox(anime.infobox);
  const matchRes =
    preMatchRes && displayTitle === previewTitle && (preMatchRes.recommended?.score || 0) >= 0.62
      ? preMatchRes
      : await api.smartMatchSources({
          animeId,
          titleCn: anime.titleCn || '',
          title: anime.title || '',
          aliases,
          airDate: anime.airDate || '',
        });
  const matches = matchRes.results || [];
  const rec = matchRes.recommended || null;
  const binding = matchRes.binding || null;

  const chosenSrc =
    (preferredSourceId && matches.find((m) => m.sourceId === preferredSourceId && m.items.length > 0)) ||
    (rec && matches.find((m) => m.sourceId === rec.sourceId && m.items.length > 0)) ||
    matches.find((m) => m.ok && m.items.length > 0) ||
    matches[0];

  let chosenCand = null;
  let routes = [];
  if (chosenSrc && chosenSrc.items.length > 0) {
    let candIdx = 0;
    if (rec && rec.sourceId === chosenSrc.sourceId && rec.candidateIndex < chosenSrc.items.length) {
      candIdx = rec.candidateIndex;
    }
    chosenCand = chosenSrc.items[candIdx] || chosenSrc.items[0];
    if (Array.isArray(chosenCand.routes) && chosenCand.routes.length > 0) {
      routes = chosenCand.routes;
    } else {
      const det = await api.getSourceDetail(chosenSrc.sourceId, chosenCand.id);
      routes = det.routes || [];
    }
  }

  let routeIdx = 0;
  const targetRouteName = preferredRouteName || rec?.routeName || binding?.route_name || '';
  if (targetRouteName && routes.length > 0) {
    const foundIdx = routes.findIndex((r) => r.name === targetRouteName);
    if (foundIdx >= 0) routeIdx = foundIdx;
  }

  const eps = routes[routeIdx]?.episodes || [];
  const chosenEp = eps.find((e) => Number(e.number) === initialEpNum) || eps[0] || null;

  session = {
    anime,
    sourceId: chosenSrc?.sourceId || '',
    sourceName: chosenSrc?.sourceName || '',
    candidateId: chosenCand?.id ? String(chosenCand.id) : '',
    candidateTitle: chosenCand?.title || '',
    binding,
    routes,
    routeIndex: routeIdx,
    episode: chosenEp,
    allSourceMatches: matches,
  };
  app.state.activePlaySession = session;
  return session;
}

export function buildPlayerShellHtml({
  animeTitle,
  dmkConfig,
  srConfig,
  audioConfig,
  subConfig = {
    enabled: true,
    fontSize: 24,
    bottomOffset: 7,
    bgOpacity: 0.45,
    color: '#ffffff',
    respectAssStyle: true,
    offsetSec: 0,
  },
  currentPlaybackRate,
  initialVolume,
  initialMuted,
  skipOpSeconds,
  extPlayersInfo,
  playerFavRecord,
}) {
  return `
    <div class="player-layout" id="player-layout">
      <div class="player-primary">
        <!-- Video Cinema Stage -->
        <div class="video-stage" id="video-stage">
          <video id="animer-video" playsinline preload="auto" crossorigin="anonymous"></video>
          <canvas id="superres-canvas" class="superres-canvas hidden" data-sr-mode="${escapeHtml(srConfig.mode)}" data-sr-status="off"></canvas>
          <div class="subtitle-overlay" id="subtitle-overlay" aria-live="off"></div>
          <canvas id="danmaku-canvas" class="danmaku-canvas"></canvas>

          <div class="subtitle-drop-overlay hidden" id="subtitle-drop-overlay">
            <div class="subtitle-drop-card">
              ${icon('subtitles')}
              <div>松开鼠标加载外挂字幕（.ass / .srt / .vtt）或本地视频（.mp4 / .mkv / .webm）</div>
            </div>
          </div>

          <div class="sr-compare-overlay hidden" id="sr-compare-overlay">
            <div class="sr-compare-divider" id="sr-compare-divider" title="左右拖动对比原画与超分效果">
              <div class="sr-compare-handle">原画 ◂▸ 超分</div>
            </div>
          </div>

          <div class="video-overlay-status" id="video-loading-overlay">
            <div class="spinner"></div>
            <div id="video-loading-text">正在解析视频流并建立本地代理…</div>
          </div>

          <div class="video-osd" id="video-osd"></div>
          <div class="screenshot-flash" id="screenshot-flash" aria-hidden="true"></div>

          <button type="button" class="skip-op-pill hidden" id="skip-op-floating-btn" title="跳过片头 (S)">
            <span>跳过片头</span>
            <span class="tabular">+${skipOpSeconds}s</span>
          </button>

          <!-- Custom macOS Frosted Controls -->
          <div class="player-controls" id="player-controls">
            <div class="scrubber-wrap" id="scrubber-wrap">
              <div class="scrubber-hover-tip" id="scrubber-hover-tip">00:00</div>
              <canvas id="danmaku-heatmap-canvas" class="scrubber-heatmap-canvas ${dmkConfig.heatmapEnabled ? '' : 'hidden'}" aria-hidden="true"></canvas>
              <div class="scrubber-track">
                <div class="scrubber-rail">
                  <div class="scrubber-buffered" id="scrubber-buffered"></div>
                  <div class="scrubber-played" id="scrubber-played"></div>
                </div>
                <div class="scrubber-thumb-pos" id="scrubber-thumb-pos">
                  <div class="scrubber-thumb" id="scrubber-thumb"></div>
                </div>
              </div>
            </div>

            <div class="controls-row">
              <div class="controls-left">
                <button class="ctrl-btn" id="ctrl-play" title="播放 / 暂停 (Space)">${icon('play')}</button>
                <button class="ctrl-btn" id="ctrl-next" title="下一集 (N)">${icon('next')}</button>
                <span class="time-readout" id="time-readout">00:00 / 00:00</span>

                <div class="volume-group">
                  <button class="ctrl-btn" id="ctrl-mute" title="静音 (M)">${initialMuted || initialVolume === 0 ? icon('mute') : icon('volume')}</button>
                  <input type="range" id="ctrl-volume" class="range-slider volume-slider" min="0" max="1" step="0.02" value="${initialVolume}" aria-label="音量" />
                </div>
              </div>

              <div class="controls-right">
                <button class="ctrl-btn ${dmkConfig.enabled ? 'active' : ''}" id="ctrl-danmaku-toggle" title="开关弹幕 (D)">
                  ${icon('danmaku')} <span>弹</span>
                </button>

                <div class="popover-anchor">
                  <button class="ctrl-btn" id="ctrl-danmaku-settings" title="Kazumi 风格弹幕设置">${icon('sliders')}</button>
                  <div class="player-popover dmk-popover-rich hidden" id="danmaku-popover">
                    <div class="dmk-popover-tabs" id="dmk-popover-tabs">
                      <button type="button" class="dmk-popover-tab active" data-dmk-pop-tab="appearance">外观与速度</button>
                      <button type="button" class="dmk-popover-tab" data-dmk-pop-tab="filter">过滤与来源</button>
                    </div>

                    <div id="dmk-pop-pane-appearance">
                      <div class="dmk-setting-row">
                        <div class="dmk-setting-label"><span>不透明度</span><span class="tabular" id="dmk-val-opacity">${Math.round(dmkConfig.opacity * 100)}%</span></div>
                        <input type="range" id="dmk-opacity" class="range-slider" min="0.2" max="1" step="0.05" value="${dmkConfig.opacity}" />
                      </div>
                      <div class="dmk-setting-row">
                        <div class="dmk-setting-label"><span>字号大小</span><span class="tabular" id="dmk-val-size">${dmkConfig.fontSize}px</span></div>
                        <input type="range" id="dmk-size" class="range-slider" min="14" max="36" step="1" value="${dmkConfig.fontSize}" />
                      </div>
                      <div class="dmk-setting-row">
                        <div class="dmk-setting-label"><span>字体粗细</span><span class="tabular" id="dmk-val-weight">${dmkConfig.fontWeight}</span></div>
                        <input type="range" id="dmk-weight" class="range-slider" min="300" max="800" step="100" value="${dmkConfig.fontWeight}" />
                      </div>
                      <div class="dmk-setting-row">
                        <div class="dmk-setting-label"><span>描边粗细</span><span class="tabular" id="dmk-val-stroke">${dmkConfig.strokeWidth.toFixed(1)}px</span></div>
                        <input type="range" id="dmk-stroke" class="range-slider" min="0" max="3" step="0.5" value="${dmkConfig.strokeWidth}" />
                      </div>
                      <div class="dmk-setting-row">
                        <div class="dmk-setting-label"><span>行高间距</span><span class="tabular" id="dmk-val-lineheight">${dmkConfig.lineHeight.toFixed(1)}×</span></div>
                        <input type="range" id="dmk-lineheight" class="range-slider" min="1.0" max="2.0" step="0.1" value="${dmkConfig.lineHeight}" />
                      </div>
                      <div class="dmk-setting-row">
                        <div class="dmk-setting-label"><span>滚动持续时间</span><span class="tabular" id="dmk-val-duration">${dmkConfig.duration.toFixed(0)}s</span></div>
                        <input type="range" id="dmk-duration" class="range-slider" min="3" max="16" step="1" value="${dmkConfig.duration}" />
                      </div>
                      <div class="dmk-setting-row">
                        <div class="dmk-setting-label"><span>显示区域</span><span class="tabular" id="dmk-val-area">${Math.round(dmkConfig.area * 100)}%</span></div>
                        <input type="range" id="dmk-area" class="range-slider" min="0.25" max="1" step="0.25" value="${dmkConfig.area}" />
                      </div>
                      <div class="dmk-check-grid">
                        <label class="dmk-check-item"><input type="checkbox" id="dmk-safe-area" ${dmkConfig.safeArea ? 'checked' : ''} /> 防挡字幕</label>
                        <label class="dmk-check-item"><input type="checkbox" id="dmk-massive-mode" ${dmkConfig.massiveMode ? 'checked' : ''} /> 海量弹幕</label>
                        <label class="dmk-check-item"><input type="checkbox" id="dmk-follow-speed" ${dmkConfig.followSpeed ? 'checked' : ''} /> 跟随倍速</label>
                        <label class="dmk-check-item"><input type="checkbox" id="dmk-disable-color" ${dmkConfig.disableColor ? 'checked' : ''} /> 纯白模式</label>
                        <label class="dmk-check-item"><input type="checkbox" id="dmk-auto-scale" ${dmkConfig.autoScaleFont ? 'checked' : ''} /> 字号自适应</label>
                        <label class="dmk-check-item"><input type="checkbox" id="dmk-heatmap-enabled" ${dmkConfig.heatmapEnabled ? 'checked' : ''} /> 高能进度条</label>
                      </div>
                    </div>

                    <div id="dmk-pop-pane-filter" class="hidden">
                      <div style="font-size:11.5px;color:var(--text-tertiary);margin-bottom:6px">类型与合并</div>
                      <div class="dmk-check-grid" style="margin-top:0;margin-bottom:12px">
                        <label class="dmk-check-item"><input type="checkbox" id="dmk-merge" ${dmkConfig.merge ? 'checked' : ''} /> 合并重复 (×N)</label>
                        <label class="dmk-check-item"><input type="checkbox" id="dmk-hide-scroll" ${dmkConfig.hideScroll ? 'checked' : ''} /> 屏蔽滚动</label>
                        <label class="dmk-check-item"><input type="checkbox" id="dmk-hide-top" ${dmkConfig.hideTop ? 'checked' : ''} /> 屏蔽顶部</label>
                        <label class="dmk-check-item"><input type="checkbox" id="dmk-hide-bottom" ${dmkConfig.hideBottom ? 'checked' : ''} /> 屏蔽底部</label>
                      </div>

                      <div style="font-size:11.5px;color:var(--text-tertiary);margin-bottom:6px">聚合来源过滤（实时生效）</div>
                      <div class="dmk-chip-row" style="margin-bottom:12px">
                        <button type="button" class="dmk-chip ${dmkConfig.sourceBilibili ? 'active' : ''}" data-dmk-src="sourceBilibili">BiliBili</button>
                        <button type="button" class="dmk-chip ${dmkConfig.sourceAnimeko ? 'active' : ''}" data-dmk-src="sourceAnimeko">Animeko</button>
                        <button type="button" class="dmk-chip ${dmkConfig.sourceTencent ? 'active' : ''}" data-dmk-src="sourceTencent">腾讯</button>
                        <button type="button" class="dmk-chip ${dmkConfig.sourceIqiyi ? 'active' : ''}" data-dmk-src="sourceIqiyi">爱奇艺</button>
                        <button type="button" class="dmk-chip ${dmkConfig.sourceGamer ? 'active' : ''}" data-dmk-src="sourceGamer">巴哈</button>
                        <button type="button" class="dmk-chip ${dmkConfig.sourceDandan ? 'active' : ''}" data-dmk-src="sourceDandan">弹弹play</button>
                        <button type="button" class="dmk-chip ${dmkConfig.sourceOther ? 'active' : ''}" data-dmk-src="sourceOther">其他</button>
                      </div>

                      <button type="button" class="btn btn-sm" id="dmk-open-shield-panel" style="width:100%">
                        管理关键词 / 正则屏蔽词 (${dmkConfig.shieldRules.length}) →
                      </button>
                    </div>
                  </div>
                </div>

                <div class="popover-anchor">
                  <button class="ctrl-btn" id="ctrl-subtitle-btn" title="外挂字幕 .ass / .srt / .vtt (C)" aria-label="外挂字幕">
                    ${icon('subtitles')}
                  </button>
                  <div class="player-popover sub-popover hidden" id="subtitle-popover">
                    <div class="sr-popover-header">
                      <span class="sr-popover-title">外挂字幕</span>
                      <span class="sr-metrics-bar" id="sub-status-badge">未加载</span>
                    </div>

                    <div style="display:flex;gap:6px;margin-bottom:8px">
                      <label class="btn btn-primary btn-sm" style="flex:1;cursor:pointer;justify-content:center">
                        加载 .ass / .srt / .vtt
                        <input type="file" id="sub-file-input" accept=".ass,.ssa,.srt,.vtt" multiple style="display:none" />
                      </label>
                      <button type="button" class="btn btn-sm" id="sub-toggle-btn" title="开关字幕 (C)">显示</button>
                    </div>

                    <div class="sub-track-list" id="sub-track-list">
                      <div style="font-size:11.5px;color:var(--text-tertiary);padding:4px 2px">支持直接拖放 .ass / .srt / .vtt 字幕文件到视频画面上</div>
                    </div>

                    <div class="sr-divider-hr"></div>

                    <div class="dmk-setting-row">
                      <div class="dmk-setting-label">
                        <span>时间轴偏移</span>
                        <span class="tabular" id="sub-val-offset">0.0s</span>
                      </div>
                      <div class="sub-shift-row">
                        <button type="button" class="btn btn-sm" data-sub-shift="-5">-5s</button>
                        <button type="button" class="btn btn-sm" data-sub-shift="-0.5">-0.5</button>
                        <button type="button" class="btn btn-sm" data-sub-shift="-0.1">-0.1</button>
                        <button type="button" class="btn btn-sm" data-sub-shift="0">0</button>
                        <button type="button" class="btn btn-sm" data-sub-shift="0.1">+0.1</button>
                        <button type="button" class="btn btn-sm" data-sub-shift="0.5">+0.5</button>
                        <button type="button" class="btn btn-sm" data-sub-shift="5">+5s</button>
                      </div>
                    </div>

                    <div class="dmk-setting-row">
                      <div class="dmk-setting-label"><span>字幕字号</span><span class="tabular" id="sub-val-size">${subConfig.fontSize}px</span></div>
                      <input type="range" id="sub-font-size" class="range-slider" min="16" max="44" step="1" value="${subConfig.fontSize}" />
                    </div>
                    <div class="dmk-setting-row">
                      <div class="dmk-setting-label"><span>底部边距</span><span class="tabular" id="sub-val-bottom">${subConfig.bottomOffset}%</span></div>
                      <input type="range" id="sub-bottom-offset" class="range-slider" min="2" max="25" step="1" value="${subConfig.bottomOffset}" />
                    </div>
                    <div class="dmk-setting-row">
                      <div class="dmk-setting-label"><span>背景不透明度</span><span class="tabular" id="sub-val-bg">${Math.round(subConfig.bgOpacity * 100)}%</span></div>
                      <input type="range" id="sub-bg-opacity" class="range-slider" min="0" max="0.85" step="0.05" value="${subConfig.bgOpacity}" />
                    </div>

                    <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:8px">
                      <div style="display:flex;align-items:center;gap:6px">
                        <span style="font-size:11.5px;color:var(--text-secondary)">颜色</span>
                        ${['#ffffff', '#ffe58f', '#a5f3fc']
                          .map(
                            (hex) =>
                              `<button type="button" class="sub-color-swatch ${subConfig.color === hex ? 'active' : ''}" data-sub-color="${hex}" style="background:${hex}" title="${hex}" aria-label="字幕颜色 ${hex}"></button>`
                          )
                          .join('')}
                      </div>
                      <label class="dmk-check-item" style="margin:0">
                        <input type="checkbox" id="sub-respect-ass" ${subConfig.respectAssStyle ? 'checked' : ''} /> 保留 ASS 样式
                      </label>
                    </div>
                  </div>
                </div>

                <div class="popover-anchor">
                  <button class="ctrl-btn ${srConfig.mode !== 'off' ? 'active' : ''}" id="ctrl-superres-btn" title="GPU 实时超分辨率 (U)">
                    ${icon('sparkles')} <span id="ctrl-superres-label">${escapeHtml(SUPER_RES_MODE_MAP[srConfig.mode]?.shortLabel || '超分')}</span>
                  </button>
                  <div class="player-popover sr-popover hidden" id="superres-popover">
                    <div class="sr-popover-header">
                      <span class="sr-popover-title">GPU 实时超分辨率</span>
                      <span class="sr-metrics-bar ${srConfig.mode !== 'off' ? 'active' : ''}" id="sr-metrics-badge">${srConfig.mode === 'off' ? '原画直出' : '初始化中…'}</span>
                    </div>

                    <div class="sr-mode-list" id="sr-mode-list">
                      ${SUPER_RES_MODES.map(
                        (m) => `
                        <button type="button" class="sr-mode-item ${m.id === srConfig.mode ? 'active' : ''}" data-sr-mode="${m.id}">
                          <span class="sr-mode-name">${escapeHtml(m.label)}</span>
                          <span class="sr-mode-desc">${escapeHtml(m.desc)}</span>
                        </button>`
                      ).join('')}
                    </div>

                    <div class="sr-divider-hr"></div>

                    <div class="dmk-setting-row">
                      <div class="dmk-setting-label"><span>锐化与线条强度</span><span class="tabular" id="sr-val-strength">${Math.round(srConfig.strength * 100)}%</span></div>
                      <input type="range" id="sr-strength" class="range-slider" min="0" max="1" step="0.05" value="${srConfig.strength}" />
                    </div>
                    <div class="dmk-setting-row">
                      <div class="dmk-setting-label"><span>动漫降噪（Anime4K）</span><span class="tabular" id="sr-val-denoise">${Math.round(srConfig.denoise * 100)}%</span></div>
                      <input type="range" id="sr-denoise" class="range-slider" min="0" max="1" step="0.05" value="${srConfig.denoise}" />
                    </div>

                    <div class="dmk-check-grid" style="margin-top:10px">
                      <label class="dmk-check-item"><input type="checkbox" id="sr-compare-toggle" /> 分屏对比</label>
                      <label class="dmk-check-item"><input type="checkbox" id="sr-vivid-toggle" ${srConfig.vivid ? 'checked' : ''} /> 色彩通透</label>
                    </div>
                  </div>
                </div>

                <div class="popover-anchor">
                  <button class="ctrl-btn ${audioConfig.mode !== 'off' ? 'active' : ''}" id="ctrl-audio-btn" title="实时音质增强 / 均衡器 (A)" aria-label="音质增强">
                    ${icon('audio')}
                  </button>
                  <div class="player-popover audio-popover hidden" id="audio-popover">
                    <div class="sr-popover-header">
                      <span class="sr-popover-title">实时音质增强</span>
                      <div style="display:flex;align-items:center;gap:5px">
                        <span class="sr-metrics-bar ${audioConfig.mode !== 'off' ? 'active' : ''}" id="audio-status-badge">${audioConfig.mode === 'off' ? '原声直出' : escapeHtml(AUDIO_PRESET_MAP[audioConfig.mode]?.label || '增强')}</span>
                        <button type="button" class="audio-ab-btn" id="audio-ab-btn" title="瞬间切换原声对比增强效果">A/B 原声</button>
                      </div>
                    </div>

                    <div class="dmk-popover-tabs" id="audio-popover-tabs">
                      <button type="button" class="dmk-popover-tab active" data-audio-pop-tab="presets">预设与增强</button>
                      <button type="button" class="dmk-popover-tab" data-audio-pop-tab="eq">5段均衡器</button>
                    </div>

                    <div id="audio-pop-pane-presets">
                      <div class="audio-preset-grid" id="audio-mode-list">
                        ${AUDIO_PRESETS.map(
                          (p) => `
                          <button type="button" class="sr-mode-item audio-preset-btn ${p.id === audioConfig.mode ? 'active' : ''}" data-audio-mode="${p.id}" title="${escapeHtml(p.desc)}">
                            <span class="sr-mode-name">${escapeHtml(p.label)}</span>
                            <span class="sr-mode-desc">${escapeHtml(p.id === 'off' ? '无处理直出' : p.id === 'anime' ? '去闷糊·声优清晰' : p.id === 'vocal' ? '对白突出·低杂音' : p.id === 'cinema' ? '低频饱满·宽声场' : '防爆音·夜听护耳')}</span>
                          </button>`
                        ).join('')}
                      </div>

                      <div class="sr-divider-hr"></div>

                      <label class="dmk-check-item" style="margin-bottom:6px">
                        <input type="checkbox" id="audio-norm-toggle" ${audioConfig.loudnessNorm ? 'checked' : ''} />
                        <span>智能响度平衡（防爆音 / 提对白）</span>
                      </label>

                      <div class="dmk-setting-row">
                        <div class="dmk-setting-label"><span>音量增益（防片源过小）</span><span class="tabular" id="audio-val-boost">${Math.round(audioConfig.boost * 100)}%</span></div>
                        <input type="range" id="audio-boost" class="range-slider" min="1" max="2" step="0.05" value="${audioConfig.boost}" />
                      </div>
                      <div class="dmk-setting-row">
                        <div class="dmk-setting-label"><span>高频清晰度（低码率修复）</span><span class="tabular" id="audio-val-clarity">${Math.round(audioConfig.clarity * 100)}%</span></div>
                        <input type="range" id="audio-clarity" class="range-slider" min="0" max="1" step="0.05" value="${audioConfig.clarity}" />
                      </div>
                      <div class="dmk-setting-row" style="margin-bottom:0">
                        <div class="dmk-setting-label"><span>声场拓宽（Mid-Side 立体声）</span><span class="tabular" id="audio-val-spatial">${Math.round(audioConfig.spatial * 100)}%</span></div>
                        <input type="range" id="audio-spatial" class="range-slider" min="0" max="1" step="0.05" value="${audioConfig.spatial}" />
                      </div>
                    </div>

                    <div id="audio-pop-pane-eq" class="hidden">
                      <div class="audio-spectrum-wrap">
                        <canvas id="audio-spectrum-canvas" width="260" height="36"></canvas>
                      </div>
                      <div class="audio-eq-list">
                        ${AUDIO_EQ_BANDS.map(
                          (b, idx) => `
                          <div class="audio-eq-row">
                            <div class="dmk-setting-label">
                              <span>${escapeHtml(b.label)} <span style="color:var(--text-tertiary)">· ${escapeHtml(b.role)}</span></span>
                              <span class="tabular" id="audio-eq-val-${idx}">${audioConfig.eqGains[idx] >= 0 ? '+' : ''}${audioConfig.eqGains[idx].toFixed(1)} dB</span>
                            </div>
                            <input type="range" class="range-slider" data-audio-eq-idx="${idx}" min="-6" max="6" step="0.1" value="${audioConfig.eqGains[idx]}" />
                          </div>`
                        ).join('')}
                      </div>
                      <div class="audio-eq-footer">
                        <span class="tag ${audioConfig.eqCustomized ? 'tag-gold' : ''}" id="audio-eq-custom-tag" style="font-size:10.5px">${audioConfig.eqCustomized ? '已微调曲线' : '预设曲线'}</span>
                        <button type="button" class="btn btn-ghost btn-sm" id="audio-eq-reset-btn" style="height:24px;padding:0 8px;font-size:11.5px">恢复预设曲线</button>
                      </div>
                    </div>
                  </div>
                </div>

                <div class="popover-anchor">
                  <button class="ctrl-btn tabular" id="ctrl-speed-btn" title="播放倍速 ([ / ])">${currentPlaybackRate.toFixed(currentPlaybackRate % 1 === 0 ? 1 : 2)}×</button>
                  <div class="player-popover speed-popover hidden" id="speed-popover">
                    ${SPEED_OPTIONS.map(
                      (sp) =>
                        `<button class="speed-option ${Math.abs(sp - currentPlaybackRate) < 0.01 ? 'active' : ''}" data-speed="${sp}">${sp.toFixed(sp % 1 === 0 ? 1 : 2)}×</button>`
                    ).join('')}
                  </div>
                </div>

                <button class="ctrl-btn" id="ctrl-skip-op" title="跳过片头 +${skipOpSeconds}s (S)">+OP</button>
                <div class="popover-anchor">
                  <button class="ctrl-btn" id="ctrl-skip-config" title="按番设置片头/片尾跳过时间点">OP/ED</button>
                  <div class="player-popover skip-popover hidden" id="skip-markers-popover">
                    <div class="sr-popover-header">
                      <span class="sr-popover-title">片头 / 片尾跳过</span>
                      <span class="sr-metrics-bar" id="skip-markers-status">全局默认</span>
                    </div>
                    <div style="font-size:11px;color:var(--text-tertiary);margin-bottom:8px" id="skip-markers-preview">OP 默认 +${skipOpSeconds}s · ED 未设置</div>

                    <div class="skip-input-row">
                      <label for="skip-op-start">片头起点(秒)</label>
                      <input type="text" id="skip-op-start" class="input skip-time-input" placeholder="如 0 或 0:30" />
                      <button type="button" class="btn btn-sm" id="skip-set-op-start">当前时间</button>
                    </div>
                    <div class="skip-input-row">
                      <label for="skip-op-end">片头终点(秒)</label>
                      <input type="text" id="skip-op-end" class="input skip-time-input" placeholder="如 90 或 1:30" />
                      <button type="button" class="btn btn-sm" id="skip-set-op-end">当前时间</button>
                    </div>
                    <div class="skip-input-row">
                      <label for="skip-ed-start">片尾起点(秒)</label>
                      <input type="text" id="skip-ed-start" class="input skip-time-input" placeholder="如 1320 或 22:00" />
                      <button type="button" class="btn btn-sm" id="skip-set-ed-start">当前时间</button>
                    </div>

                    <div class="dmk-check-grid" style="margin-top:8px;margin-bottom:10px">
                      <label class="dmk-check-item"><input type="checkbox" id="skip-auto-op" /> 自动跳过片头</label>
                      <label class="dmk-check-item"><input type="checkbox" id="skip-auto-ed" /> 片尾自动下一集</label>
                    </div>

                    <div style="display:flex;gap:6px">
                      <button type="button" class="btn btn-primary btn-sm" id="skip-save-btn" style="flex:1">保存本番记忆</button>
                      <button type="button" class="btn btn-sm" id="skip-reset-btn">恢复默认</button>
                    </div>
                  </div>
                </div>
                <div class="popover-anchor ctrl-btn-split">
                  <button class="ctrl-btn" id="ctrl-screenshot-btn" title="一键截图 (G)，Shift+G 切换模式" aria-label="一键截图">${icon('camera')}</button>
                  <button class="ctrl-btn ctrl-split-caret" id="ctrl-screenshot-menu" title="截图模式与保存设置" aria-label="截图设置">▾</button>
                  <div class="player-popover screenshot-popover hidden" id="screenshot-popover">
                    <div class="sr-popover-header">
                      <span class="sr-popover-title">一键截图</span>
                      <span class="sr-metrics-bar active" id="screenshot-mode-badge">含弹幕/字幕</span>
                    </div>
                    <div class="sr-mode-list" style="margin-bottom:8px">
                      <button type="button" class="sr-mode-item" data-shot-mode="composite">
                        <span class="sr-mode-name">合成画面（视频 + 弹幕 + 字幕）</span>
                        <span class="sr-mode-desc">按屏幕比例叠加当前弹幕与外挂字幕，适合分享名场面</span>
                      </button>
                      <button type="button" class="sr-mode-item" data-shot-mode="clean">
                        <span class="sr-mode-name">纯净画面（仅视频 / 超分帧）</span>
                        <span class="sr-mode-desc">不含弹幕和字幕，保留原始画质或实时超分细节</span>
                      </button>
                    </div>
                    <label class="dmk-check-item" style="margin-bottom:10px">
                      <input type="checkbox" id="screenshot-save-disk" />
                      <span>截图同时保存到本地目录</span>
                    </label>
                    <div style="display:flex;gap:6px">
                      <button type="button" class="btn btn-primary btn-sm" id="screenshot-capture-now" style="flex:1">立即截图 (G)</button>
                      <button type="button" class="btn btn-sm" id="screenshot-open-dir-btn">打开目录</button>
                    </div>
                  </div>
                </div>
                <button class="ctrl-btn" id="ctrl-pip" title="画中画 (I)">${icon('pip')}</button>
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
            <button class="btn btn-sm" id="player-offline-cache-btn" title="离线缓存当前剧集与弹幕，无网也可流畅观看">
              ${icon('download')} <span id="player-offline-cache-label">离线缓存</span>
            </button>
            <button class="btn btn-sm" id="copy-proxy-url-btn" title="复制本地代理流地址">复制流地址</button>
            <button class="btn btn-sm ${playerFavRecord ? 'is-fav-active' : ''}" id="player-fav-btn" title="一键加入或移出追番列表">
              ${playerFavRecord ? `★ ${FAV_STATUS_LABEL[playerFavRecord.status] || '已追番'}` : '+ 追番'}
            </button>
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
}
