import { escapeHtml, formatRelativeTime } from '../../api.js';

export const SETTINGS_CATEGORIES = [
  { id: 'playback', label: '播放与字幕', icon: 'play', desc: '容灾换源、跳过片头片尾、倍速与外挂字幕' },
  { id: 'media', label: '画质与音质', icon: 'sparkles', desc: 'WebGL GPU 超分辨率与 Web Audio 实时 DSP' },
  { id: 'danmaku', label: '弹幕引擎', icon: 'danmaku', desc: '大陆优先免配置弹幕、聚合开关与全局屏蔽词' },
  { id: 'external', label: '外置播放器', icon: 'external', desc: 'macOS IINA / mpv 路径检测与本地代理传流' },
  { id: 'sync', label: '账号与云同步', icon: 'cloud', desc: 'Bangumi 双向同步、钥匙串托管与 iCloud 备份' },
  { id: 'data', label: '数据与诊断', icon: 'folder', desc: 'SQLite 存储、封面缓存、JSON 备份与运行日志' },
  { id: 'update', label: '软件更新', icon: 'download', desc: '应用内检测更新、SHA-256 校验与自替换重启' },
];

const VALID_SECTION_SET = new Set(SETTINGS_CATEGORIES.map((c) => c.id));

export function normalizeSettingsSection(section) {
  const clean = String(section || '').trim().toLowerCase();
  return VALID_SECTION_SET.has(clean) ? clean : 'playback';
}

export function matchesSettingsQuery(haystack, query) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return true;
  const text = String(haystack || '').toLowerCase();
  const tokens = q.split(/\s+/).filter(Boolean);
  return tokens.every((tok) => text.includes(tok));
}

export function formatBytes(bytes) {
  const n = Number(bytes || 0);
  if (!n) return '';
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatBgmAccountStatus(me) {
  if (me?.connected && me?.user) {
    return `已绑定：${me.user.nickname || me.user.username} (@${me.user.username})`;
  }
  if (me?.configured && me?.error) {
    return `认证异常：${me.error}`;
  }
  return '未绑定 Bangumi 账号（公开番剧检索无需填写）';
}

export function formatBgmLastSync(ts, username) {
  if (!ts) return '尚未执行双向同步';
  return `上次同步：${formatRelativeTime(ts)}${username ? ` · @${username}` : ''}`;
}

export function formatKeychainBadge(kc) {
  if (!kc?.supported) return { cls: '', text: '非 macOS 环境不可用' };
  if (kc.enabled) {
    return {
      cls: 'tag-ok',
      text: kc.storedKeys?.length
        ? `已启用 · 托管 ${kc.storedKeys.length} 项密钥（SQLite 无明文）`
        : '已启用 · 钥匙串托管就绪',
    };
  }
  return { cls: 'tag-blue', text: 'macOS 钥匙串就绪（当前存于本地 SQLite）' };
}

export function formatKeychainHint(kc) {
  if (!kc?.supported) {
    return '仅 macOS 系统支持通过系统钥匙串（Keychain）加密托管 Bangumi Token 与弹弹play AppSecret';
  }
  if (kc.enabled) {
    const labels = (kc.storedKeys || []).map((k) => kc.managedKeyLabels?.[k] || k);
    const listText =
      labels.length > 0
        ? `已加密托管：${labels.join('、')}`
        : '填写 Bangumi Token 或弹弹play Secret 后将自动写入系统钥匙串';
    return `${listText}（服务标识：${kc.service || 'com.xypkq.animer'}，SQLite 中不保留明文）`;
  }
  return '开启后将自动把 Bangumi Token 与弹弹play AppSecret 迁移至 macOS 登录钥匙串加密存储，并清除数据库明文';
}

export function formatICloudBadge(ic) {
  if (!ic?.available) return { cls: 'tag-gold', text: '未就绪' };
  return {
    cls: 'tag-ok',
    text: ic.isCustomDir ? '自定义同步目录已就绪' : 'iCloud Drive 已就绪',
  };
}

export function formatICloudSummary(ic) {
  if (!ic?.available) {
    return ic?.reason || '未检测到可写的 iCloud Drive 目录，请在下方填写自定义同步文件夹';
  }
  const latest = ic.latestBackup;
  if (!latest) {
    return `同步目录：${ic.syncDir}（尚无云端备份，点击「立即备份到 iCloud」即可创建首份快照）`;
  }
  const ts = latest.exportedAt ? formatRelativeTime(Date.parse(latest.exportedAt)) : '刚刚';
  const sz = latest.sizeBytes ? formatBytes(latest.sizeBytes) : '';
  const c = latest.counts || {};
  return `最近备份：${ts} · 来自 ${latest.deviceName || '本机'} · 追番 ${c.favorites || 0} 部 / 历史 ${c.watchHistory || 0} 条 / 插件 ${c.customSources || 0} 个${sz ? ` (${sz})` : ''}`;
}

export function renderSnapshotOptions(ic) {
  const opts = [];
  if (ic?.latestBackup) {
    opts.push(
      `<option value="">最新备份（${escapeHtml(ic.latestBackup.deviceName || '本机')} · ${escapeHtml(
        String(ic.latestBackup.exportedAt || '').slice(0, 16).replace('T', ' ')
      )}）</option>`
    );
  } else {
    opts.push(`<option value="">暂无云端快照</option>`);
  }
  for (const snap of ic?.snapshots || []) {
    const ts = String(snap.exportedAt || '').slice(0, 16).replace('T', ' ');
    opts.push(
      `<option value="${escapeHtml(snap.fileName)}">${escapeHtml(ts)} · ${escapeHtml(snap.deviceName || 'Mac')} (${snap.counts?.favorites || 0}部)</option>`
    );
  }
  return opts.join('');
}

export function formatImgCacheHint(diag) {
  const ic = diag?.imageCache;
  if (!ic) return '封面缓存自动限制在 120 MB / 600 张内，超额自动按 LRU 清理';
  const used = ic.diskBytes > 0 ? formatBytes(ic.diskBytes) : '0 KB';
  const max = formatBytes(ic.maxDiskBytes || 120 * 1024 * 1024);
  return `当前已缓存 ${ic.diskItems || 0} 张封面（${used} / ${max} 上限 · 保留 ${ic.ttlDays || 7} 天 · 超额自动 LRU 清理）`;
}

export function formatApiCacheHint(diag) {
  const ac = diag?.apiCache;
  if (!ac) {
    return '可随时导出追番列表、观看历史与源状态为 JSON 文件（自动脱敏敏感密钥），或清空 API 缓存（不影响观影报告题材标签）';
  }
  const sz = ac.approxBytes > 0 ? formatBytes(ac.approxBytes) : '0 KB';
  return `当前 API 缓存 ${ac.totalRows || 0} 条（约 ${sz} · 过期项开机及每小时自动瘦身）；清空缓存不会影响观影报告的题材与制作公司数据`;
}

export function formatLogHint(diag) {
  if (!diag?.logPath) return '持久化运行日志自动轮转（单文件上限 2 MB）';
  const sz = diag.logFileSize ? formatBytes(diag.logFileSize) : '0 KB';
  return `${diag.logPath}（${sz} · 运行内存 ${diag.memoryRssMb || 0} MB · 自动脱敏与 2 MB 轮转）`;
}

export function buildPlaybackSectionHtml({ settings }) {
  return `
    <section class="settings-group" data-group-id="playback-core">
      <h2 class="settings-group-title">播放体验与追番流转</h2>
      <div class="settings-card">
        <div class="settings-row" data-keywords="容灾 切线 换源 自动 播放 故障 failover">
          <div>
            <div class="settings-label">播放异常时自动切线/换源（智能容灾）</div>
            <div class="settings-hint">解析失败、403、嗅探超时或缓冲中断时，自动顺延尝试当前源其他线路或备用动漫源并保留播放进度</div>
          </div>
          <div class="settings-control">
            <label class="switch">
              <input type="checkbox" id="set-auto-failover" ${settings.autoSourceFailover !== false ? 'checked' : ''} />
              <span class="switch-slider"></span>
            </label>
          </div>
        </div>

        <div class="settings-row" data-keywords="追番 状态 流转 想看 在看 看过 收藏">
          <div>
            <div class="settings-label">追番状态自动流转（想看 → 在看 → 看过）</div>
            <div class="settings-hint">播放已收藏的「想看」番剧满 15 秒自动改为「在看」，看完最后一集自动标记为「看过」</div>
          </div>
          <div class="settings-control">
            <label class="switch">
              <input type="checkbox" id="set-auto-track-fav" ${settings.autoTrackFavorites !== false ? 'checked' : ''} />
              <span class="switch-slider"></span>
            </label>
          </div>
        </div>

        <div class="settings-row" data-keywords="倍速 速度 playback rate speed">
          <div>
            <div class="settings-label">默认播放倍速</div>
            <div class="settings-hint">播放器内切换倍速会自动记忆，下次打开番剧自动沿用该速度</div>
          </div>
          <div class="settings-control">
            <select id="set-default-speed" class="select" style="width:110px">
              ${[0.5, 0.75, 1, 1.25, 1.5, 1.75, 2]
                .map(
                  (sp) =>
                    `<option value="${sp}" ${Math.abs(Number(settings.playerPlaybackRate ?? 1) - sp) < 0.01 ? 'selected' : ''}>${sp.toFixed(sp % 1 === 0 ? 1 : 2)}×</option>`
                )
                .join('')}
            </select>
          </div>
        </div>

        <div class="settings-row" data-keywords="跳过 片头 op skip seconds 快捷键">
          <div>
            <div class="settings-label">跳过片头秒数（快捷键 S）</div>
            <div class="settings-hint">在播放器中按 S 键或点击浮现胶囊快速跳过 OP 的秒数</div>
          </div>
          <div class="settings-control">
            <input type="number" id="set-skip-op" class="input tabular" style="width:110px" min="10" max="300" value="${Number(settings.skipOpSeconds || 85)}" />
          </div>
        </div>

        <div class="settings-row" data-keywords="片头 胶囊 浮现 按钮 skip op pill">
          <div>
            <div class="settings-label">片头时段浮现「跳过片头」按钮</div>
            <div class="settings-hint">剧集开场时段在画面右下角浮现一键跳过胶囊，跳过后自动隐藏</div>
          </div>
          <div class="settings-control">
            <label class="switch">
              <input type="checkbox" id="set-show-skip-op-pill" ${settings.showSkipOpPill !== false ? 'checked' : ''} />
              <span class="switch-slider"></span>
            </label>
          </div>
        </div>

        <div class="settings-row" data-keywords="片尾 ed 自动跳过 下一集 auto skip">
          <div>
            <div class="settings-label">自动跳过片尾秒数（0 为关闭）</div>
            <div class="settings-hint">距离本集结束剩余该秒数时提示并自动跳转下一集（如设为 85），0 表示不自动跳过</div>
          </div>
          <div class="settings-control">
            <input type="number" id="set-auto-skip-ed" class="input tabular" style="width:110px" min="0" max="240" value="${Number(settings.autoSkipEdSeconds || 0)}" />
          </div>
        </div>

        <div class="settings-row" data-keywords="hls cdn m3u8 safari chrome 浏览器">
          <div>
            <div class="settings-label">非 Safari 浏览器加载 CDN hls.js</div>
            <div class="settings-hint">macOS Safari / 原生客户端自带硬件 HLS；Chrome 如需播放 MPEG-TS .m3u8 可启用此项或运行 vendor 脚本</div>
          </div>
          <div class="settings-control">
            <label class="switch">
              <input type="checkbox" id="set-cdn-hls" ${settings.useCdnHlsFallback !== false ? 'checked' : ''} />
              <span class="switch-slider"></span>
            </label>
          </div>
        </div>
      </div>
    </section>

    <section class="settings-group" data-group-id="playback-subtitles">
      <h2 class="settings-group-title">外挂字幕（ASS / SSA / SRT / VTT）</h2>
      <div class="settings-card">
        <div class="settings-row" data-keywords="字幕 字号 ass ssa srt vtt gb18030 subtitle">
          <div>
            <div class="settings-label">外挂字幕默认字号</div>
            <div class="settings-hint">支持 <code>.ass</code> / <code>.ssa</code> / <code>.srt</code> / <code>.vtt</code> 拖放加载与 GB18030 自动转码，播放器内按 <code>C</code> 开关，当前 <strong class="tabular" id="set-sub-font-val">${Number(settings.subtitleFontSize ?? 24)}px</strong></div>
          </div>
          <div class="settings-control">
            <input type="range" id="set-sub-font-size" class="range-slider" style="width:140px" min="16" max="44" step="1" value="${Number(settings.subtitleFontSize ?? 24)}" />
          </div>
        </div>

        <div class="settings-row" data-keywords="字幕 背景 透明度 描边 subtitle opacity">
          <div>
            <div class="settings-label">外挂字幕默认背景不透明度</div>
            <div class="settings-hint">设为 0% 呈现纯描边透明字幕，当前 <strong class="tabular" id="set-sub-bg-val">${Math.round(Number(settings.subtitleBgOpacity ?? 0.45) * 100)}%</strong></div>
          </div>
          <div class="settings-control">
            <input type="range" id="set-sub-bg-opacity" class="range-slider" style="width:140px" min="0" max="0.85" step="0.05" value="${Number(settings.subtitleBgOpacity ?? 0.45)}" />
          </div>
        </div>

        <div class="settings-row" data-keywords="字幕 外置 iina mpv sub-file sub-delay 挂载">
          <div>
            <div class="settings-label">外置播放器（IINA / mpv）自动挂载当前外挂字幕</div>
            <div class="settings-hint">调用本机 IINA 或 mpv 时自动同步当前加载的本地字幕与时间轴偏移（<code>--sub-file</code> / <code>--sub-delay</code>）</div>
          </div>
          <div class="settings-control">
            <label class="switch">
              <input type="checkbox" id="set-sub-ext-sync" ${settings.subtitleExternalSync !== false ? 'checked' : ''} />
              <span class="switch-slider"></span>
            </label>
          </div>
        </div>
      </div>
    </section>

    <section class="settings-group" data-group-id="playback-notifications">
      <h2 class="settings-group-title">追番更新检测与 macOS 系统通知</h2>
      <div class="settings-card">
        <div class="settings-row" data-keywords="追番 更新 检测 通知 macos notification 提醒">
          <div>
            <div class="settings-label">自动检测「在看」番剧新集更新</div>
            <div class="settings-hint">低频轮询「在看」番剧的绑定源或高优先级源，发现新集上架后推送 macOS 系统通知并点亮侧栏更新角标（同一集不重复推送）</div>
          </div>
          <div class="settings-control">
            <label class="switch">
              <input type="checkbox" id="set-ep-watch-enabled" ${settings.episodeWatchEnabled !== false ? 'checked' : ''} />
              <span class="switch-slider"></span>
            </label>
          </div>
        </div>

        <div class="settings-row" data-keywords="追番 检查 频率 间隔 轮询 interval">
          <div>
            <div class="settings-label">追番更新检查频率</div>
            <div class="settings-hint">单部番剧自带节流冷却，避免高频访问源站；上次检测：<span id="set-ep-watch-last">${settings.episodeWatchLastRunAt ? escapeHtml(formatRelativeTime(settings.episodeWatchLastRunAt)) : '尚未检测'}</span></div>
          </div>
          <div class="settings-control">
            <select id="set-ep-watch-interval" class="select" style="width:140px">
              ${[
                [30, '每 30 分钟'],
                [60, '每 1 小时'],
                [120, '每 2 小时（推荐）'],
                [360, '每 6 小时'],
                [720, '每 12 小时'],
              ]
                .map(
                  ([val, lbl]) =>
                    `<option value="${val}" ${Number(settings.episodeWatchIntervalMinutes || 120) === val ? 'selected' : ''}>${lbl}</option>`
                )
                .join('')}
            </select>
          </div>
        </div>

        <div class="settings-row" data-keywords="通知 权限 测试 立即检测 notification permission test">
          <div>
            <div class="settings-label">系统通知权限与测试</div>
            <div class="settings-hint" id="set-ep-watch-perm-hint">点击通知可自动聚焦 Animer 窗口并直达新集播放页；如未弹出横幅请在 macOS「系统设置 → 通知 → Animer」允许通知</div>
          </div>
          <div class="settings-control" style="gap:8px;flex-wrap:wrap">
            <button type="button" class="btn btn-sm" id="btn-ep-watch-perm">请求通知权限</button>
            <button type="button" class="btn btn-sm" id="btn-ep-watch-check">立即检测更新</button>
            <button type="button" class="btn btn-primary btn-sm" id="btn-ep-watch-test">发送测试通知</button>
          </div>
        </div>
      </div>
    </section>

    <section class="settings-group" data-group-id="playback-screenshot">
      <h2 class="settings-group-title">一键截图与剪贴板（快捷键 G）</h2>
      <div class="settings-card">
        <div class="settings-row" data-keywords="截图 模式 纯净 合成 弹幕 字幕 剪贴板 screenshot G">
          <div>
            <div class="settings-label">默认截图模式</div>
            <div class="settings-hint">播放器内按 <code>G</code> 一键截图写入系统剪贴板，按 <code>Shift + G</code> 快速切换模式；原生 macOS 客户端直写 <code>NSPasteboard</code></div>
          </div>
          <div class="settings-control">
            <select id="set-screenshot-mode" class="select" style="width:200px">
              <option value="composite" ${(settings.screenshotMode || 'composite') === 'composite' ? 'selected' : ''}>合成画面（视频 + 弹幕 + 字幕）</option>
              <option value="clean" ${settings.screenshotMode === 'clean' ? 'selected' : ''}>纯净画面（仅视频 / 超分帧）</option>
            </select>
          </div>
        </div>

        <div class="settings-row" data-keywords="截图 保存 本地 目录 归档 screenshot save disk">
          <div>
            <div class="settings-label">截图时同时保存到本地目录</div>
            <div class="settings-hint">开启后除复制剪贴板外，同步将 PNG 归档到本地磁盘（默认 <code>~/Pictures/Animer</code>）</div>
          </div>
          <div class="settings-control">
            <label class="switch">
              <input type="checkbox" id="set-screenshot-save-disk" ${settings.screenshotSaveToDisk ? 'checked' : ''} />
              <span class="switch-slider"></span>
            </label>
          </div>
        </div>

        <div class="settings-row" data-keywords="截图 路径 目录 folder screenshot dir">
          <div>
            <div class="settings-label">自定义截图保存目录（可选）</div>
            <div class="settings-hint">留空则默认保存至 <code>~/Pictures/Animer</code></div>
          </div>
          <div class="settings-control" style="gap:8px;flex-wrap:wrap">
            <input type="text" id="set-screenshot-dir" class="input" style="width:210px" placeholder="留空使用 ~/Pictures/Animer" value="${escapeHtml(settings.screenshotDir || '')}" />
            <button type="button" class="btn btn-sm" id="btn-open-screenshots-dir">打开目录</button>
          </div>
        </div>
      </div>
    </section>
  `;
}

export function buildMediaSectionHtml({ settings }) {
  return `
    <section class="settings-group" data-group-id="media-superres">
      <h2 class="settings-group-title">画质与超分辨率（GPU 实时着色器）</h2>
      <div class="settings-card">
        <div class="settings-row" data-keywords="超分 超分辨率 画质 anime4k cas webgl metal gpu 着色器">
          <div>
            <div class="settings-label">默认超分辨率模式</div>
            <div class="settings-hint">基于 Apple Silicon WebGL2 Metal GPU 实时渲染，按实际视频帧率同步（低功耗），播放器内可按 <code>U</code> 键随时切换并开启分屏对比</div>
          </div>
          <div class="settings-control">
            <select id="set-sr-mode" class="select">
              <option value="off" ${(settings.superResMode || 'off') === 'off' ? 'selected' : ''}>关闭（原画直出）</option>
              <option value="cas" ${settings.superResMode === 'cas' ? 'selected' : ''}>轻度锐化 (FidelityFX CAS · 适合 1080p)</option>
              <option value="anime4k-fast" ${settings.superResMode === 'anime4k-fast' ? 'selected' : ''}>Anime4K 均衡（推荐 · 720p/1080p）</option>
              <option value="anime4k-hq" ${settings.superResMode === 'anime4k-hq' ? 'selected' : ''}>Anime4K 极致（三通道去噪+线条细化 · 老番）</option>
            </select>
          </div>
        </div>

        <div class="settings-row" data-keywords="锐化 线条 强度 超分 superres strength">
          <div>
            <div class="settings-label">默认锐化与线条强度</div>
            <div class="settings-hint">控制线条修复与防振铃自适应锐化力度，当前 <strong class="tabular" id="set-sr-strength-val">${Math.round(Number(settings.superResStrength ?? 0.65) * 100)}%</strong></div>
          </div>
          <div class="settings-control">
            <input type="range" id="set-sr-strength" class="range-slider" style="width:150px" min="0" max="1" step="0.05" value="${Number(settings.superResStrength ?? 0.65)}" />
          </div>
        </div>

        <div class="settings-row" data-keywords="降噪 噪点 超分 anime4k denoise">
          <div>
            <div class="settings-label">默认动漫降噪强度</div>
            <div class="settings-hint">在 Anime4K 模式下平滑低码率色块噪点并保留黑线边缘，当前 <strong class="tabular" id="set-sr-denoise-val">${Math.round(Number(settings.superResDenoise ?? 0.35) * 100)}%</strong></div>
          </div>
          <div class="settings-control">
            <input type="range" id="set-sr-denoise" class="range-slider" style="width:150px" min="0" max="1" step="0.05" value="${Number(settings.superResDenoise ?? 0.35)}" />
          </div>
        </div>

        <div class="settings-row" data-keywords="外置 glsl 着色器 iina mpv 超分 联动">
          <div>
            <div class="settings-label">外置播放器（IINA / mpv）自动联动 GLSL 超分着色器</div>
            <div class="settings-hint">调用本机 IINA 或 mpv 时自动挂载内置 <code>animer-cas.glsl</code> / <code>animer-anime4k.glsl</code> 着色器与 <code>ewa_lanczossharp</code> 缩放器</div>
          </div>
          <div class="settings-control">
            <label class="switch">
              <input type="checkbox" id="set-sr-ext-sync" ${settings.superResExternalSync !== false ? 'checked' : ''} />
              <span class="switch-slider"></span>
            </label>
          </div>
        </div>
      </div>
    </section>

    <section class="settings-group" data-group-id="media-audio">
      <h2 class="settings-group-title">音质增强与均衡器（Web Audio 实时 DSP）</h2>
      <div class="settings-card">
        <div class="settings-row" data-keywords="音质 音效 均衡器 eq dsp 声优 剧场 深夜 audio">
          <div>
            <div class="settings-label">默认音质预设</div>
            <div class="settings-hint">内置 5 段参数均衡器、低码率高频谐波补偿、Mid-Side 声场拓宽与 -1dB 防削波限幅器，播放器内可按 <code>A</code> 键快速切换并支持 A/B 原声对比</div>
          </div>
          <div class="settings-control">
            <select id="set-audio-mode" class="select">
              <option value="anime" ${(settings.audioMode || 'anime') === 'anime' ? 'selected' : ''}>动漫增强（推荐 · 去闷糊+声优清晰+空气感）</option>
              <option value="off" ${settings.audioMode === 'off' ? 'selected' : ''}>原声直出（关闭 DSP）</option>
              <option value="vocal" ${settings.audioMode === 'vocal' ? 'selected' : ''}>声优人声（突出角色对白清晰度）</option>
              <option value="cinema" ${settings.audioMode === 'cinema' ? 'selected' : ''}>剧场声场（饱满低频 + 宽阔立体声）</option>
              <option value="night" ${settings.audioMode === 'night' ? 'selected' : ''}>深夜均衡（压平爆音防吵人，轻声对白清晰）</option>
            </select>
          </div>
        </div>

        <div class="settings-row" data-keywords="响度 平衡 爆音 音量差 loudness norm">
          <div>
            <div class="settings-label">默认开启智能响度平衡</div>
            <div class="settings-hint">自动压缩 OP/爆炸与轻声对白之间的巨大音量差，听感更平稳舒适</div>
          </div>
          <div class="settings-control">
            <label class="switch">
              <input type="checkbox" id="set-audio-norm" ${settings.audioLoudnessNorm ? 'checked' : ''} />
              <span class="switch-slider"></span>
            </label>
          </div>
        </div>

        <div class="settings-row" data-keywords="音量 增益 放大 boost preamp">
          <div>
            <div class="settings-label">默认音量增益（防片源声音过小）</div>
            <div class="settings-hint">内置砖墙限幅器防止失真爆音，当前 <strong class="tabular" id="set-audio-boost-val">${Math.round(Number(settings.audioBoost ?? 1.0) * 100)}%</strong></div>
          </div>
          <div class="settings-control">
            <input type="range" id="set-audio-boost" class="range-slider" style="width:150px" min="1" max="2" step="0.05" value="${Number(settings.audioBoost ?? 1.0)}" />
          </div>
        </div>

        <div class="settings-row" data-keywords="高频 清晰度 空气感 低码率 clarity">
          <div>
            <div class="settings-label">默认高频清晰度（低码率空气感修复）</div>
            <div class="settings-hint">补偿 96–128kbps 流媒体丢失的高频泛音细节，当前 <strong class="tabular" id="set-audio-clarity-val">${Math.round(Number(settings.audioClarity ?? 0.3) * 100)}%</strong></div>
          </div>
          <div class="settings-control">
            <input type="range" id="set-audio-clarity" class="range-slider" style="width:150px" min="0" max="1" step="0.05" value="${Number(settings.audioClarity ?? 0.3)}" />
          </div>
        </div>

        <div class="settings-row" data-keywords="声场 立体声 拓宽 spatial mid-side">
          <div>
            <div class="settings-label">默认声场拓宽（Mid-Side 立体声）</div>
            <div class="settings-hint">保持居中对白稳定不偏移，适度拓宽 BGM 与环境声场，当前 <strong class="tabular" id="set-audio-spatial-val">${Math.round(Number(settings.audioSpatial ?? 0.25) * 100)}%</strong></div>
          </div>
          <div class="settings-control">
            <input type="range" id="set-audio-spatial" class="range-slider" style="width:150px" min="0" max="1" step="0.05" value="${Number(settings.audioSpatial ?? 0.25)}" />
          </div>
        </div>

        <div class="settings-row" data-keywords="外置 音质 ffmpeg dynaudnorm iina mpv">
          <div>
            <div class="settings-label">外置播放器（IINA / mpv）自动联动 FFmpeg 音质滤镜</div>
            <div class="settings-hint">调用本机 IINA 或 mpv 时自动同步均衡器、<code>dynaudnorm</code> 响度平衡、<code>extrastereo</code> 声场与防爆音限幅</div>
          </div>
          <div class="settings-control">
            <label class="switch">
              <input type="checkbox" id="set-audio-ext-sync" ${settings.audioExternalSync !== false ? 'checked' : ''} />
              <span class="switch-slider"></span>
            </label>
          </div>
        </div>
      </div>
    </section>
  `;
}

export function buildDanmakuSectionHtml({ settings }) {
  return `
    <section class="settings-group" data-group-id="danmaku-service">
      <h2 class="settings-group-title">独立弹幕服务（大陆优先：B站 / Animeko / 腾讯 / 爱奇艺 · 免配置）</h2>
      <div class="settings-card">
        <div class="settings-row" data-keywords="弹幕 来源 模式 b站 bilibili animeko 腾讯 爱奇艺 巴哈 弹弹play">
          <div>
            <div class="settings-label">弹幕来源模式</div>
            <div class="settings-hint">默认「智能自动（大陆优先）」免配置依次尝试 <strong>B站 → Animeko 大陆公益库 → 腾讯视频 → 爱奇艺</strong>，全部未命中再由巴哈姆特兜底；如完全不想看台湾巴哈弹幕，可切换「仅大陆弹幕」</div>
          </div>
          <div class="settings-control">
            <select id="set-danmaku-provider" class="select">
              <option value="auto" ${(settings.danmakuProvider || 'auto') === 'auto' ? 'selected' : ''}>智能自动（大陆优先：B站→Animeko→腾讯→爱奇艺→巴哈兜底）</option>
              <option value="mainland" ${settings.danmakuProvider === 'mainland' ? 'selected' : ''}>仅大陆弹幕（B站 + Animeko + 腾讯 + 爱奇艺，不含巴哈）</option>
              <option value="bilibili" ${settings.danmakuProvider === 'bilibili' ? 'selected' : ''}>仅 B站公开弹幕（WBI 免配置）</option>
              <option value="animeko" ${settings.danmakuProvider === 'animeko' ? 'selected' : ''}>仅 Animeko 大陆公益弹幕库（免配置）</option>
              <option value="tencent" ${settings.danmakuProvider === 'tencent' ? 'selected' : ''}>仅腾讯视频弹幕（免配置）</option>
              <option value="iqiyi" ${settings.danmakuProvider === 'iqiyi' ? 'selected' : ''}>仅爱奇艺弹幕（免配置）</option>
              <option value="gamer" ${settings.danmakuProvider === 'gamer' ? 'selected' : ''}>仅巴哈姆特动画疯（台湾，免配置）</option>
              <option value="dandanplay" ${settings.danmakuProvider === 'dandanplay' ? 'selected' : ''}>仅弹弹play / 自建 danmu_api</option>
            </select>
          </div>
        </div>

        <div class="settings-row" data-keywords="聚合 弹幕源 开关 bilibili animeko 腾讯 爱奇艺 巴哈 弹弹play">
          <div>
            <div class="settings-label">聚合来源显示开关</div>
            <div class="settings-hint">同 Kazumi 弹幕源开关，可按偏好屏蔽单个平台来源，播放器内亦可实时切换</div>
          </div>
          <div class="settings-control" style="gap:10px;flex-wrap:wrap">
            <label class="dmk-check-item"><input type="checkbox" id="set-dmk-src-bili" ${settings.danmakuSourceBilibili !== false ? 'checked' : ''} /> BiliBili</label>
            <label class="dmk-check-item"><input type="checkbox" id="set-dmk-src-animeko" ${settings.danmakuSourceAnimeko !== false ? 'checked' : ''} /> Animeko</label>
            <label class="dmk-check-item"><input type="checkbox" id="set-dmk-src-tencent" ${settings.danmakuSourceTencent !== false ? 'checked' : ''} /> 腾讯视频</label>
            <label class="dmk-check-item"><input type="checkbox" id="set-dmk-src-iqiyi" ${settings.danmakuSourceIqiyi !== false ? 'checked' : ''} /> 爱奇艺</label>
            <label class="dmk-check-item"><input type="checkbox" id="set-dmk-src-gamer" ${settings.danmakuSourceGamer !== false ? 'checked' : ''} /> Gamer 巴哈</label>
            <label class="dmk-check-item"><input type="checkbox" id="set-dmk-src-dandan" ${settings.danmakuSourceDandan !== false ? 'checked' : ''} /> 弹弹play</label>
          </div>
        </div>

        <div class="settings-row" data-keywords="简繁 转换 合并 重复 弹幕 pakku">
          <div>
            <div class="settings-label">简繁转换 & 相同弹幕合并（×N）</div>
            <div class="settings-hint">弹弹play 接口支持自动简繁转换；开启合并后 15 秒内重复弹幕折叠为带 <code>×N</code> 计数的单条弹幕</div>
          </div>
          <div class="settings-control" style="gap:10px;flex-wrap:wrap">
            <select id="set-dmk-chconvert" class="select" style="width:130px">
              <option value="1" ${Number(settings.danmakuChConvert ?? 1) === 1 ? 'selected' : ''}>转为简体</option>
              <option value="2" ${Number(settings.danmakuChConvert ?? 1) === 2 ? 'selected' : ''}>转为繁体</option>
              <option value="0" ${Number(settings.danmakuChConvert ?? 1) === 0 ? 'selected' : ''}>保持原样</option>
            </select>
            <label class="dmk-check-item"><input type="checkbox" id="set-dmk-merge" ${settings.danmakuMerge !== false ? 'checked' : ''} /> 合并重复弹幕</label>
          </div>
        </div>

        <div class="settings-row" data-keywords="高能 进度条 热力 曲线 弹幕 密度 heatmap">
          <div>
            <div class="settings-label">弹幕高能进度条（热力曲线）</div>
            <div class="settings-hint">在播放器进度条上方叠加半透明弹幕密度波形，快速定位名场面与高能段落；仅在弹幕/片长变化时重绘，播放零额外开销</div>
          </div>
          <div class="settings-control">
            <label class="switch">
              <input type="checkbox" id="set-dmk-heatmap" ${settings.danmakuHeatmapEnabled !== false ? 'checked' : ''} />
              <span class="switch-slider"></span>
            </label>
          </div>
        </div>

        <div class="settings-row" data-keywords="屏蔽词 过滤 正则 弹幕 剧透 shield regex" style="flex-direction:column;align-items:stretch;gap:8px">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap">
            <div>
              <div class="settings-label">全局弹幕屏蔽词（支持关键词与 <code>/正则/</code>）</div>
              <div class="settings-hint">添加后对所有番剧实时生效，并随「导出备份」与 iCloud 同步一并保存</div>
            </div>
            <div style="display:flex;gap:6px">
              <input type="text" id="set-shield-input" data-no-autosave="1" class="input" style="width:210px" placeholder="如：剧透 或 /^第一$/" />
              <button type="button" class="btn btn-sm" id="set-shield-add-btn">添加</button>
            </div>
          </div>
          <div class="dmk-chip-row" id="set-shield-list"></div>
        </div>

        <div class="settings-row" data-keywords="弹弹play 服务器 danmu_api dandanplay url">
          <div>
            <div class="settings-label">弹弹play / 自定义兼容服务器地址（可选）</div>
            <div class="settings-hint">默认官方地址 <code>https://api.dandanplay.net</code>，也可填自建兼容 <code>danmu_api</code> 中继（如 <code>http://127.0.0.1:9321/87654321</code>，免 AppId）</div>
          </div>
          <div class="settings-control">
            <input type="text" id="set-dandan-url" class="input" value="${escapeHtml(settings.dandanplayBaseUrl || 'https://api.dandanplay.net')}" />
          </div>
        </div>

        <div class="settings-row" data-keywords="弹弹play appid 开发者 dandanplay">
          <div>
            <div class="settings-label">弹弹play AppId（可选）</div>
            <div class="settings-hint">不填也能用 B站 + Animeko + 腾讯 + 爱奇艺；在 <a href="https://dev.dandanplay.com/" target="_blank" rel="noreferrer">弹弹play 开发者中心</a> 免费申请后可进一步解锁全网聚合大陆弹幕</div>
          </div>
          <div class="settings-control">
            <input type="text" id="set-dandan-appid" class="input" placeholder="可选，留空自动使用大陆免配置引擎" value="${escapeHtml(settings.dandanplayAppId || '')}" />
          </div>
        </div>

        <div class="settings-row" data-keywords="弹弹play appsecret 密钥 钥匙串 keychain dandanplay">
          <div>
            <div class="settings-label">弹弹play AppSecret（可选）</div>
            <div class="settings-hint">用于生成请求签名 <code>X-Signature</code>，可在「账号与云同步」开启 macOS 钥匙串加密托管</div>
          </div>
          <div class="settings-control">
            <input type="password" id="set-dandan-secret" class="input" placeholder="可选" value="${escapeHtml(settings.dandanplayAppSecret || '')}" />
          </div>
        </div>

        <div class="settings-row" data-keywords="弹幕 连通性 测试 连接">
          <div>
            <div class="settings-label">连通性验证</div>
            <div class="settings-hint">按当前弹幕模式实时测试 B站 / Animeko / 腾讯视频 / 爱奇艺 / 巴哈姆特 / 弹弹play 连通状态</div>
          </div>
          <div class="settings-control">
            <button class="btn btn-sm" id="test-dandan-btn">测试弹幕连接</button>
          </div>
        </div>
      </div>
    </section>
  `;
}

export function buildExternalSectionHtml({ settings, extInfo }) {
  const iina = extInfo?.players?.iina || {};
  const mpv = extInfo?.players?.mpv || {};
  return `
    <section class="settings-group" data-group-id="external-players">
      <h2 class="settings-group-title">外置播放器联动（macOS IINA / mpv）</h2>
      <div class="settings-card">
        <div class="settings-row" data-keywords="iina 检测 状态 外置 播放器">
          <div>
            <div class="settings-label">IINA 检测状态</div>
            <div class="settings-hint">${iina.installed ? `已检测到：${escapeHtml(iina.cliPath || iina.appPath)}` : `未检测到 IINA（可通过 <code>brew install --cask iina</code> 安装）`}</div>
          </div>
          <div class="settings-control">
            <span class="tag ${iina.installed ? 'tag-ok' : ''}">${iina.installed ? '已就绪' : '未安装'}</span>
          </div>
        </div>

        <div class="settings-row" data-keywords="iina 路径 可执行 cli path">
          <div>
            <div class="settings-label">自定义 IINA 可执行路径（可选）</div>
            <div class="settings-hint">留空则自动探测 <code>/Applications/IINA.app/Contents/MacOS/iina-cli</code></div>
          </div>
          <div class="settings-control">
            <input type="text" id="set-iina-path" class="input" placeholder="/Applications/IINA.app/Contents/MacOS/iina-cli" value="${escapeHtml(settings.iinaPath || '')}" />
          </div>
        </div>

        <div class="settings-row" data-keywords="mpv 检测 状态 外置 播放器">
          <div>
            <div class="settings-label">mpv 检测状态</div>
            <div class="settings-hint">${mpv.installed ? `已检测到：${escapeHtml(mpv.cliPath)}` : `未检测到 mpv（可通过 <code>brew install mpv</code> 安装）`}</div>
          </div>
          <div class="settings-control">
            <span class="tag ${mpv.installed ? 'tag-ok' : ''}">${mpv.installed ? '已就绪' : '未安装'}</span>
          </div>
        </div>

        <div class="settings-row" data-keywords="mpv 路径 homebrew path">
          <div>
            <div class="settings-label">自定义 mpv 路径（可选）</div>
            <div class="settings-hint">留空则自动探测 <code>/opt/homebrew/bin/mpv</code> 与 <code>PATH</code></div>
          </div>
          <div class="settings-control">
            <input type="text" id="set-mpv-path" class="input" placeholder="/opt/homebrew/bin/mpv" value="${escapeHtml(settings.mpvPath || '')}" />
          </div>
        </div>

        <div class="settings-row" data-keywords="传流 代理 直链 防盗链 proxy direct iina mpv">
          <div>
            <div class="settings-label">外置播放器传流模式</div>
            <div class="settings-hint">推荐通过本地流媒体代理传给 IINA/mpv，自动解决防盗链 403 与加密 .m3u8</div>
          </div>
          <div class="settings-control">
            <select id="set-ext-mode" class="select">
              <option value="proxy" ${settings.externalPlayerMode !== 'direct' ? 'selected' : ''}>本地代理流（推荐）</option>
              <option value="direct" ${settings.externalPlayerMode === 'direct' ? 'selected' : ''}>上游直链 + HTTP Header</option>
            </select>
          </div>
        </div>
      </div>
    </section>
  `;
}

export function buildSyncSecuritySectionHtml({ settings, bgmMeState, keychainState, icloudState }) {
  const kcBadge = formatKeychainBadge(keychainState);
  const icBadge = formatICloudBadge(icloudState);
  return `
    <section class="settings-group" data-group-id="sync-bangumi">
      <h2 class="settings-group-title">Bangumi 账号双向同步</h2>
      <div class="settings-card">
        <div class="settings-row" data-keywords="bangumi token 账号 令牌 登录 点格子 bgm">
          <div>
            <div class="settings-label">
              Bangumi Personal Access Token
              <span class="tag ${bgmMeState?.connected ? 'tag-ok' : bgmMeState?.configured ? 'tag-gold' : ''}" id="bgm-account-status" style="margin-left:8px;font-weight:500">${escapeHtml(formatBgmAccountStatus(bgmMeState))}</span>
            </div>
            <div class="settings-hint">在 <code>next.bgm.tv/demo/access-token</code> 生成个人令牌后填入，即可跨设备双向同步「想看 / 在看 / 看过 / 搁置」与每集点格子进度</div>
          </div>
          <div class="settings-control">
            <input type="password" id="set-bgm-token" class="input" placeholder="填入个人 Access Token" value="${escapeHtml(settings.bangumiToken || '')}" />
            <button class="btn btn-sm" id="test-bgm-btn">验证账号</button>
          </div>
        </div>

        <div class="settings-row" data-keywords="bangumi 自动 推送 同步 追番">
          <div>
            <div class="settings-label">追番变更时自动实时推送到 Bangumi</div>
            <div class="settings-hint">在 Animer 中收藏或修改状态（想看 / 在看 / 看过 / 搁置）时，后台静默同步至 Bangumi 收藏</div>
          </div>
          <div class="settings-control">
            <label class="switch">
              <input type="checkbox" id="set-bgm-auto-sync" ${settings.bangumiAutoSync ? 'checked' : ''} />
              <span class="switch-slider"></span>
            </label>
          </div>
        </div>

        <div class="settings-row" data-keywords="bangumi 点格子 85% 剧集 进度">
          <div>
            <div class="settings-label">播放达 85% 自动点亮 Bangumi 剧集进度（点格子）</div>
            <div class="settings-hint">开启自动同步或手动同步时，将观看进度 ≥ 85% 的分集自动标记为 Bangumi「看过」</div>
          </div>
          <div class="settings-control">
            <label class="switch">
              <input type="checkbox" id="set-bgm-sync-eps" ${settings.bangumiSyncEpisodes !== false ? 'checked' : ''} />
              <span class="switch-slider"></span>
            </label>
          </div>
        </div>

        <div class="settings-row" data-keywords="bangumi 手动 双向 同步 拉取 推送">
          <div>
            <div class="settings-label">手动双向同步</div>
            <div class="settings-hint tabular" id="bgm-last-sync-hint">${escapeHtml(formatBgmLastSync(settings.bangumiLastSyncAt, bgmMeState?.user?.username || settings.bangumiUsername))}</div>
          </div>
          <div class="settings-control" style="flex-wrap:wrap">
            <button class="btn btn-primary btn-sm" id="btn-bgm-sync-both">立即双向同步</button>
            <button class="btn btn-sm" id="btn-bgm-sync-pull">仅从 Bangumi 拉取</button>
            <button class="btn btn-sm" id="btn-bgm-sync-push">仅推送本地</button>
          </div>
        </div>
      </div>
    </section>

    <section class="settings-group" data-group-id="sync-native">
      <h2 class="settings-group-title">原生安全与 iCloud 同步（macOS 钥匙串 & 跨 Mac 备份）</h2>
      <div class="settings-card">
        <div class="settings-row" data-keywords="keychain 钥匙串 安全 加密 密钥 token secret">
          <div>
            <div class="settings-label">
              使用 macOS 钥匙串（Keychain）加密托管敏感密钥
              <span class="tag ${kcBadge.cls}" id="keychain-status-badge" style="margin-left:8px;font-weight:500">${escapeHtml(kcBadge.text)}</span>
            </div>
            <div class="settings-hint" id="keychain-status-hint">${escapeHtml(formatKeychainHint(keychainState))}</div>
          </div>
          <div class="settings-control">
            <label class="switch">
              <input type="checkbox" id="set-use-keychain" data-no-autosave="1" ${keychainState?.enabled ? 'checked' : ''} ${!keychainState?.supported ? 'disabled' : ''} />
              <span class="switch-slider"></span>
            </label>
          </div>
        </div>

        <div class="settings-row" data-keywords="脚本 插件 安全 隔离 source mjs 风险 script">
          <div>
            <div class="settings-label">允许执行自定义 JS 脚本动漫源（<code>.source.mjs</code>）</div>
            <div class="settings-hint">默认关闭（仅允许声明式 JSON 规则，推荐）。<code>.source.mjs</code> 脚本在本地 Node 进程内运行，拥有完整读写与网络权限，仅在你完全信任源码时开启</div>
          </div>
          <div class="settings-control">
            <label class="switch">
              <input type="checkbox" id="set-allow-script-plugins" ${settings.allowScriptPlugins ? 'checked' : ''} />
              <span class="switch-slider"></span>
            </label>
          </div>
        </div>

        <div class="settings-row" data-keywords="icloud drive 云盘 备份 跨设备 finder" style="align-items:flex-start;flex-wrap:wrap">
          <div style="flex:1;min-width:240px">
            <div class="settings-label">
              iCloud Drive 跨设备备份与同步
              <span class="tag ${icBadge.cls}" id="icloud-status-badge" style="margin-left:8px;font-weight:500">${escapeHtml(icBadge.text)}</span>
            </div>
            <div class="settings-hint selectable" id="icloud-status-summary">${escapeHtml(formatICloudSummary(icloudState))}</div>
          </div>
          <div class="settings-control" style="flex-wrap:wrap">
            <button class="btn btn-primary btn-sm" id="btn-icloud-backup" ${!icloudState?.available ? 'disabled' : ''}>立即备份到 iCloud</button>
            <button class="btn btn-sm" id="btn-icloud-open-dir" ${!icloudState?.available ? 'disabled' : ''}>在 Finder 中打开</button>
          </div>
        </div>

        <div class="settings-row" data-keywords="icloud 自动 备份 快照 云端">
          <div>
            <div class="settings-label">自动备份到 iCloud Drive</div>
            <div class="settings-hint">追番列表、观看进度或设置变化后后台防抖自动写入云端（严格脱敏 API 密钥，最多保留最近 10 份滚动快照）</div>
          </div>
          <div class="settings-control">
            <label class="switch">
              <input type="checkbox" id="set-icloud-auto" ${settings.icloudAutoBackup ? 'checked' : ''} />
              <span class="switch-slider"></span>
            </label>
          </div>
        </div>

        <div class="settings-row" data-keywords="icloud 插件 动漫源 json mjs 规则 同步">
          <div>
            <div class="settings-label">一并同步自定义动漫源规则与插件（<code>.source.json</code> / <code>.source.mjs</code>）</div>
            <div class="settings-hint">声明式 JSON 规则将自动备份与恢复；<code>.source.mjs</code> 脚本源仅在上方「允许执行自定义 JS 脚本动漫源」开启时恢复，防止云端静默引入可执行脚本</div>
          </div>
          <div class="settings-control">
            <label class="switch">
              <input type="checkbox" id="set-icloud-sources" ${settings.icloudSyncCustomSources !== false ? 'checked' : ''} />
              <span class="switch-slider"></span>
            </label>
          </div>
        </div>

        <div class="settings-row" data-keywords="icloud 自定义 目录 dropbox onedrive 路径">
          <div>
            <div class="settings-label">自定义云盘同步目录（可选）</div>
            <div class="settings-hint">留空默认使用 <code>~/Library/Mobile Documents/com~apple~CloudDocs/Animer</code>，也可指定 Dropbox / OneDrive 绝对路径</div>
          </div>
          <div class="settings-control">
            <input type="text" id="set-icloud-dir" class="input" placeholder="留空自动使用 macOS iCloud Drive" value="${escapeHtml(settings.icloudBackupDir || '')}" />
          </div>
        </div>

        <div class="settings-row" data-keywords="icloud 恢复 合并 快照 restore merge">
          <div>
            <div class="settings-label">从 iCloud 快照智能合并恢复</div>
            <div class="settings-hint">按最新时间戳智能合并追番、观影热力图、历史进度与插件，保留本机密钥与路径，并先自动生成回滚快照</div>
          </div>
          <div class="settings-control" style="flex-wrap:wrap">
            <select id="set-icloud-snapshot" data-no-autosave="1" class="select" style="max-width:220px">${renderSnapshotOptions(icloudState)}</select>
            <button class="btn btn-sm" id="btn-icloud-restore" ${!icloudState?.available || !icloudState?.latestBackup ? 'disabled' : ''}>智能合并恢复</button>
          </div>
        </div>
      </div>
    </section>
  `;
}

export function buildDataSectionHtml({ storageEngine, dbPath, diagState }) {
  return `
    <section class="settings-group" data-group-id="data-storage">
      <h2 class="settings-group-title">本地数据管理与运行诊断</h2>
      <div class="settings-card">
        <div class="settings-row" data-keywords="数据库 sqlite 路径 存储 db">
          <div>
            <div class="settings-label">数据库位置（${escapeHtml(storageEngine)}）</div>
            <div class="settings-hint selectable"><code>${escapeHtml(dbPath)}</code>（更新软件不会影响追番、历史与已导入源）</div>
          </div>
        </div>

        <div class="settings-row" data-keywords="缓存 备份 导出 导入 json api cache 瘦身">
          <div>
            <div class="settings-label">接口缓存与数据备份</div>
            <div class="settings-hint tabular" id="diag-api-cache-desc">${escapeHtml(formatApiCacheHint(diagState))}</div>
          </div>
          <div class="settings-control" style="flex-wrap:wrap">
            <button class="btn btn-sm" id="clear-cache-btn">清空 API 缓存</button>
            <button class="btn btn-sm" id="export-data-btn">导出备份</button>
            <label class="btn btn-sm" style="cursor:pointer">
              导入备份
              <input type="file" id="import-data-input" data-no-autosave="1" accept=".json" style="display:none" />
            </label>
          </div>
        </div>

        <div class="settings-row" data-keywords="封面 磁盘 缓存 图片 image lru">
          <div>
            <div class="settings-label">封面磁盘缓存（自动限额清理）</div>
            <div class="settings-hint tabular" id="diag-img-cache-desc">${escapeHtml(formatImgCacheHint(diagState))}</div>
          </div>
          <div class="settings-control">
            <button class="btn btn-sm" id="clear-img-cache-btn">清空封面缓存</button>
          </div>
        </div>

        <div class="settings-row" data-keywords="日志 诊断 报错 log diagnostics">
          <div>
            <div class="settings-label">运行日志与故障诊断</div>
            <div class="settings-hint selectable" id="diag-log-desc">${escapeHtml(formatLogHint(diagState))}</div>
          </div>
          <div class="settings-control" style="flex-wrap:wrap">
            <button class="btn btn-sm" id="view-logs-btn">查看日志</button>
            <button class="btn btn-sm" id="open-logs-dir-btn">打开日志目录</button>
          </div>
        </div>
      </div>
    </section>
  `;
}

export function buildUpdateSectionHtml({ settings, updateState, fallbackVersion }) {
  return `
    <section class="settings-group" data-group-id="software-update">
      <h2 class="settings-group-title">软件更新（应用内自动替换与重启）</h2>
      <div class="settings-card">
        <div class="settings-row" data-keywords="版本 更新 检查 导入 zip dmg release" style="align-items:flex-start;flex-wrap:wrap">
          <div style="flex:1;min-width:240px">
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
              <span class="settings-label">当前版本 v${escapeHtml(updateState?.currentVersion || fallbackVersion)}</span>
              <span class="tag ${updateState?.installMode === 'macos-app' ? 'tag-ok' : 'tag-blue'}">
                ${updateState?.installMode === 'macos-app' ? '原生 Animer.app（支持自替换重启）' : '开发目录模式（支持热替换核心文件）'}
              </span>
            </div>
            <div class="settings-hint" id="update-status-desc" style="margin-top:5px"></div>
          </div>
          <div class="settings-control" style="flex-wrap:wrap">
            <button class="btn btn-sm" id="btn-check-update">检查更新</button>
            <label class="btn btn-sm" style="cursor:pointer" title="直接选择新版本 .zip 或 .dmg 更新包，无需手动解压覆盖">
              导入本地更新包 (.zip / .dmg)
              <input type="file" id="input-local-update-pkg" data-no-autosave="1" accept=".zip,.dmg" style="display:none" />
            </label>
          </div>
        </div>

        <div id="update-action-slot"></div>

        <div class="settings-row" data-keywords="启动 自动 检查 更新 auto update">
          <div>
            <div class="settings-label">启动时自动检查更新</div>
            <div class="settings-hint">后台静默检测新版本并在侧边栏提醒，离线时自动跳过</div>
          </div>
          <div class="settings-control">
            <label class="switch">
              <input type="checkbox" id="set-auto-update" ${settings.autoCheckUpdates !== false ? 'checked' : ''} />
              <span class="switch-slider"></span>
            </label>
          </div>
        </div>

        <div class="settings-row" data-keywords="github releases 仓库 更新源 repo">
          <div>
            <div class="settings-label">GitHub Releases 更新源</div>
            <div class="settings-hint">格式为 <code>owner/repo</code>，检查该仓库最新 Release 并自动匹配 macOS 安装包</div>
          </div>
          <div class="settings-control">
            <input type="text" id="set-update-repo" class="input" placeholder="XYPKQ896/animer" value="${escapeHtml(settings.updateRepo || 'XYPKQ896/animer')}" />
          </div>
        </div>

        <div class="settings-row" data-keywords="github 加速 代理 前缀 mirror">
          <div>
            <div class="settings-label">GitHub 下载加速前缀（可选）</div>
            <div class="settings-hint">国内网络可填加速代理前缀（如 <code>https://ghfast.top/</code>），留空则直连</div>
          </div>
          <div class="settings-control">
            <input type="text" id="set-update-mirror" class="input" placeholder="留空直连" value="${escapeHtml(settings.updateMirrorPrefix || '')}" />
          </div>
        </div>

        <div class="settings-row" data-keywords="自定义 更新 清单 latest.json manifest">
          <div>
            <div class="settings-label">自定义更新清单 URL（可选，优先于 GitHub）</div>
            <div class="settings-hint">可填入任意托管的 <code>latest.json</code> 地址（含 <code>version</code> 与 <code>appZipUrl</code>/<code>dmgUrl</code>），完全脱离 GitHub 依赖</div>
          </div>
          <div class="settings-control">
            <input type="url" id="set-update-manifest" class="input" placeholder="https://your-domain.com/animer/latest.json" value="${escapeHtml(settings.updateManifestUrl || '')}" />
          </div>
        </div>
      </div>
    </section>
  `;
}
