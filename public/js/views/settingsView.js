import { api, escapeHtml, formatRelativeTime } from '../api.js';
import { openModal } from '../components/modals.js';
import { applyStagger } from '../components/motion.js';
import { showToast } from '../components/toast.js';
import { AUDIO_PRESET_MAP } from '../player/audioEngine.js';

function formatBytes(bytes) {
  const n = Number(bytes || 0);
  if (!n) return '';
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

export async function renderSettingsView(container) {
  const [
    { settings, dataDir, dbPath, storageEngine },
    extInfo,
    initialUpdateStatus,
    initialDiag,
    initialBgmMe,
    initialKeychain,
    initialICloud,
  ] = await Promise.all([
    api.getSettings(),
    api.getExternalPlayers(),
    api.getUpdateStatus().catch(() => ({
      status: 'idle',
      currentVersion: '1.8.14',
      installMode: 'portable-dir',
      stagedReady: false,
    })),
    api.getDiagnostics(160).catch(() => null),
    api.getBangumiMe(false).catch(() => ({ configured: false, connected: false, user: null })),
    api.getKeychainStatus().catch(() => ({
      supported: false,
      enabled: false,
      service: 'com.xypkq.animer',
      storedKeys: [],
      sqlitePlaintextKeys: [],
    })),
    api.getICloudStatus().catch(() => ({
      available: false,
      syncDir: '',
      isCustomDir: false,
      reason: '无法读取同步状态',
      autoBackup: false,
      includeCustomSources: true,
      latestBackup: null,
      snapshots: [],
    })),
  ]);

  const iina = extInfo.players?.iina || {};
  const mpv = extInfo.players?.mpv || {};
  let updateState = initialUpdateStatus;
  let diagState = initialDiag;
  let bgmMeState = initialBgmMe;
  let keychainState = initialKeychain;
  let icloudState = initialICloud;
  let shieldRules = Array.isArray(settings.danmakuShieldRules) ? [...settings.danmakuShieldRules] : [];

  const formatKeychainBadge = (kc) => {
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
  };

  const formatKeychainHint = (kc) => {
    if (!kc?.supported) {
      return '仅 macOS 系统支持通过系统钥匙串（Keychain）加密托管 Bangumi Token 与弹弹play AppSecret';
    }
    if (kc.enabled) {
      const labels = (kc.storedKeys || []).map((k) => kc.managedKeyLabels?.[k] || k);
      const listText = labels.length > 0 ? `已加密托管：${labels.join('、')}` : '填写 Bangumi Token 或弹弹play Secret 后将自动写入系统钥匙串';
      return `${listText}（服务标识：${kc.service || 'com.xypkq.animer'}，SQLite 中不保留明文）`;
    }
    return '开启后将自动把 Bangumi Token 与弹弹play AppSecret 迁移至 macOS 登录钥匙串加密存储，并清除数据库明文';
  };

  const formatICloudBadge = (ic) => {
    if (!ic?.available) return { cls: 'tag-gold', text: '未就绪' };
    return {
      cls: 'tag-ok',
      text: ic.isCustomDir ? '自定义同步目录已就绪' : 'iCloud Drive 已就绪',
    };
  };

  const formatICloudSummary = (ic) => {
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
  };

  const renderSnapshotOptions = (ic) => {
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
  };

  const formatBgmAccountStatus = (me) => {
    if (me?.connected && me?.user) {
      return `已绑定：${me.user.nickname || me.user.username} (@${me.user.username})`;
    }
    if (me?.configured && me?.error) {
      return `认证异常：${me.error}`;
    }
    return '未绑定 Bangumi 账号（公开番剧检索无需填写）';
  };
  const formatBgmLastSync = (ts, username) => {
    if (!ts) return '尚未执行双向同步';
    return `上次同步：${formatRelativeTime(ts)}${username ? ` · @${username}` : ''}`;
  };

  const formatImgCacheHint = (diag) => {
    const ic = diag?.imageCache;
    if (!ic) return '封面封面缓存自动限制在 120 MB / 600 张内，超额自动按 LRU 清理';
    const used = ic.diskBytes > 0 ? formatBytes(ic.diskBytes) : '0 KB';
    const max = formatBytes(ic.maxDiskBytes || 120 * 1024 * 1024);
    return `当前已缓存 ${ic.diskItems || 0} 张封面（${used} / ${max} 上限 · 保留 ${ic.ttlDays || 7} 天 · 超额自动 LRU 清理）`;
  };
  const formatLogHint = (diag) => {
    if (!diag?.logPath) return '持久化运行日志自动轮转（单文件上限 2 MB）';
    const sz = diag.logFileSize ? formatBytes(diag.logFileSize) : '0 KB';
    return `${diag.logPath}（${sz} · 运行内存 ${diag.memoryRssMb || 0} MB · 自动脱敏与 2 MB 轮转）`;
  };

  container.innerHTML = `
    <div class="page-container" style="max-width:860px">
      <div class="page-header">
        <div>
          <h1 class="page-title">设置</h1>
          <p class="page-subtitle">软件自动更新、Kazumi 风格弹幕引擎与屏蔽词、本机 IINA / mpv 联动与本地数据存储</p>
        </div>
        <button class="btn btn-primary btn-sm" id="save-settings-btn">保存更改</button>
      </div>

      <!-- In-App Software Update (Kazumi / macOS Style) -->
      <section class="settings-group">
        <h2 class="settings-group-title">软件更新（应用内自动替换与重启）</h2>
        <div class="settings-card">
          <div class="settings-row" style="align-items:flex-start;flex-wrap:wrap">
            <div style="flex:1;min-width:260px">
              <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
                <span class="settings-label">当前版本 v${escapeHtml(updateState.currentVersion || '1.8.14')}</span>
                <span class="tag ${updateState.installMode === 'macos-app' ? 'tag-ok' : 'tag-blue'}">
                  ${updateState.installMode === 'macos-app' ? '原生 Animer.app（支持自替换重启）' : '开发目录模式（支持热替换核心文件）'}
                </span>
              </div>
              <div class="settings-hint" id="update-status-desc" style="margin-top:5px"></div>
            </div>
            <div class="settings-control" style="flex-wrap:wrap">
              <button class="btn btn-sm" id="btn-check-update">检查更新</button>
              <label class="btn btn-sm" style="cursor:pointer" title="直接选择新版本 .zip 或 .dmg 更新包，无需手动解压覆盖">
                导入本地更新包 (.zip / .dmg)
                <input type="file" id="input-local-update-pkg" accept=".zip,.dmg" style="display:none" />
              </label>
            </div>
          </div>

          <div id="update-action-slot"></div>

          <div class="settings-row">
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

          <div class="settings-row">
            <div>
              <div class="settings-label">GitHub Releases 更新源</div>
              <div class="settings-hint">格式为 <code>owner/repo</code>，检查该仓库最新 Release 并自动匹配 macOS 安装包</div>
            </div>
            <div class="settings-control">
              <input type="text" id="set-update-repo" class="input" placeholder="XYPKQ896/animer" value="${escapeHtml(settings.updateRepo || 'XYPKQ896/animer')}" />
            </div>
          </div>

          <div class="settings-row">
            <div>
              <div class="settings-label">GitHub 下载加速前缀（可选）</div>
              <div class="settings-hint">国内网络可填加速代理前缀（如 <code>https://ghfast.top/</code>），留空则直连</div>
            </div>
            <div class="settings-control">
              <input type="text" id="set-update-mirror" class="input" placeholder="留空直连" value="${escapeHtml(settings.updateMirrorPrefix || '')}" />
            </div>
          </div>

          <div class="settings-row">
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

      <!-- Danmaku Service (Mainland-First Zero-Config: Bilibili WBI + Animeko + Tencent + iQIYI + Bahamut + Dandanplay) -->
      <section class="settings-group">
        <h2 class="settings-group-title">独立弹幕服务（大陆优先：B站 / Animeko 公益库 / 腾讯视频 / 爱奇艺 · 免配置）</h2>
        <div class="settings-card">
          <div class="settings-row">
            <div>
              <div class="settings-label">弹幕来源模式</div>
              <div class="settings-hint">默认「智能自动（大陆优先）」免配置依次尝试 <strong>B站 → Animeko 大陆公益库（B站未引进日漫主力）→ 腾讯视频 → 爱奇艺</strong>，全部未命中再由巴哈姆特兜底；如完全不想看台湾巴哈弹幕，可切换「仅大陆弹幕」</div>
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

          <div class="settings-row">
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

          <div class="settings-row">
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

          <div class="settings-row" style="flex-direction:column;align-items:stretch;gap:8px">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap">
              <div>
                <div class="settings-label">全局弹幕屏蔽词（支持关键词与 <code>/正则/</code>）</div>
                <div class="settings-hint">添加后对所有番剧实时生效，并随「导出备份」一并保存</div>
              </div>
              <div style="display:flex;gap:6px">
                <input type="text" id="set-shield-input" class="input" style="width:210px" placeholder="如：剧透 或 /^第一$/" />
                <button type="button" class="btn btn-sm" id="set-shield-add-btn">添加</button>
              </div>
            </div>
            <div class="dmk-chip-row" id="set-shield-list"></div>
          </div>

          <div class="settings-row">
            <div>
              <div class="settings-label">弹弹play / 自定义兼容服务器地址（可选）</div>
              <div class="settings-hint">默认官方地址 <code>https://api.dandanplay.net</code>，也可填自建兼容 <code>danmu_api</code> 中继（如 <code>http://127.0.0.1:9321/87654321</code>，免 AppId）</div>
            </div>
            <div class="settings-control">
              <input type="text" id="set-dandan-url" class="input" value="${escapeHtml(settings.dandanplayBaseUrl || 'https://api.dandanplay.net')}" />
            </div>
          </div>

          <div class="settings-row">
            <div>
              <div class="settings-label">弹弹play AppId（可选）</div>
              <div class="settings-hint">不填也能用 B站 + Animeko + 腾讯 + 爱奇艺；在 <a href="https://dev.dandanplay.com/" target="_blank" rel="noreferrer">弹弹play 开发者中心</a> 免费申请后可进一步解锁全网聚合大陆弹幕</div>
            </div>
            <div class="settings-control">
              <input type="text" id="set-dandan-appid" class="input" placeholder="可选，留空自动使用大陆免配置引擎" value="${escapeHtml(settings.dandanplayAppId || '')}" />
            </div>
          </div>

          <div class="settings-row">
            <div>
              <div class="settings-label">弹弹play AppSecret（可选）</div>
              <div class="settings-hint">仅保存在本机 SQLite 中，用于生成请求签名 <code>X-Signature</code></div>
            </div>
            <div class="settings-control">
              <input type="password" id="set-dandan-secret" class="input" placeholder="可选" value="${escapeHtml(settings.dandanplayAppSecret || '')}" />
            </div>
          </div>

          <div class="settings-row">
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

      <!-- External Players (IINA / mpv) -->
      <section class="settings-group">
        <h2 class="settings-group-title">外置播放器联动（macOS IINA / mpv）</h2>
        <div class="settings-card">
          <div class="settings-row">
            <div>
              <div class="settings-label">IINA 检测状态</div>
              <div class="settings-hint">${iina.installed ? `已检测到：${escapeHtml(iina.cliPath || iina.appPath)}` : `未检测到 IINA（可通过 <code>brew install --cask iina</code> 安装）`}</div>
            </div>
            <div class="settings-control">
              <span class="tag ${iina.installed ? 'tag-ok' : ''}">${iina.installed ? '已就绪' : '未安装'}</span>
            </div>
          </div>

          <div class="settings-row">
            <div>
              <div class="settings-label">自定义 IINA 可执行路径（可选）</div>
              <div class="settings-hint">留空则自动探测 <code>/Applications/IINA.app/Contents/MacOS/iina-cli</code></div>
            </div>
            <div class="settings-control">
              <input type="text" id="set-iina-path" class="input" placeholder="/Applications/IINA.app/Contents/MacOS/iina-cli" value="${escapeHtml(settings.iinaPath || '')}" />
            </div>
          </div>

          <div class="settings-row">
            <div>
              <div class="settings-label">mpv 检测状态</div>
              <div class="settings-hint">${mpv.installed ? `已检测到：${escapeHtml(mpv.cliPath)}` : `未检测到 mpv（可通过 <code>brew install mpv</code> 安装）`}</div>
            </div>
            <div class="settings-control">
              <span class="tag ${mpv.installed ? 'tag-ok' : ''}">${mpv.installed ? '已就绪' : '未安装'}</span>
            </div>
          </div>

          <div class="settings-row">
            <div>
              <div class="settings-label">自定义 mpv 路径（可选）</div>
              <div class="settings-hint">留空则自动探测 <code>/opt/homebrew/bin/mpv</code> 与 <code>PATH</code></div>
            </div>
            <div class="settings-control">
              <input type="text" id="set-mpv-path" class="input" placeholder="/opt/homebrew/bin/mpv" value="${escapeHtml(settings.mpvPath || '')}" />
            </div>
          </div>

          <div class="settings-row">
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

      <!-- Super-Resolution (Real-Time GPU Shaders) -->
      <section class="settings-group">
        <h2 class="settings-group-title">画质与超分辨率（GPU 实时着色器）</h2>
        <div class="settings-card">
          <div class="settings-row">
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

          <div class="settings-row">
            <div>
              <div class="settings-label">默认锐化与线条强度</div>
              <div class="settings-hint">控制线条修复与防振铃自适应锐化力度，当前 <strong class="tabular" id="set-sr-strength-val">${Math.round(Number(settings.superResStrength ?? 0.65) * 100)}%</strong></div>
            </div>
            <div class="settings-control">
              <input type="range" id="set-sr-strength" class="range-slider" style="width:150px" min="0" max="1" step="0.05" value="${Number(settings.superResStrength ?? 0.65)}" />
            </div>
          </div>

          <div class="settings-row">
            <div>
              <div class="settings-label">默认动漫降噪强度</div>
              <div class="settings-hint">在 Anime4K 模式下平滑低码率色块噪点并保留黑线边缘，当前 <strong class="tabular" id="set-sr-denoise-val">${Math.round(Number(settings.superResDenoise ?? 0.35) * 100)}%</strong></div>
            </div>
            <div class="settings-control">
              <input type="range" id="set-sr-denoise" class="range-slider" style="width:150px" min="0" max="1" step="0.05" value="${Number(settings.superResDenoise ?? 0.35)}" />
            </div>
          </div>

          <div class="settings-row">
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

      <!-- Audio Enhancement (Real-Time Web Audio DSP) -->
      <section class="settings-group">
        <h2 class="settings-group-title">音质增强与均衡器（Web Audio 实时 DSP）</h2>
        <div class="settings-card">
          <div class="settings-row">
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

          <div class="settings-row">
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

          <div class="settings-row">
            <div>
              <div class="settings-label">默认音量增益（防片源声音过小）</div>
              <div class="settings-hint">内置砖墙限幅器防止失真爆音，当前 <strong class="tabular" id="set-audio-boost-val">${Math.round(Number(settings.audioBoost ?? 1.0) * 100)}%</strong></div>
            </div>
            <div class="settings-control">
              <input type="range" id="set-audio-boost" class="range-slider" style="width:150px" min="1" max="2" step="0.05" value="${Number(settings.audioBoost ?? 1.0)}" />
            </div>
          </div>

          <div class="settings-row">
            <div>
              <div class="settings-label">默认高频清晰度（低码率空气感修复）</div>
              <div class="settings-hint">补偿 96–128kbps 流媒体丢失的高频泛音细节，当前 <strong class="tabular" id="set-audio-clarity-val">${Math.round(Number(settings.audioClarity ?? 0.3) * 100)}%</strong></div>
            </div>
            <div class="settings-control">
              <input type="range" id="set-audio-clarity" class="range-slider" style="width:150px" min="0" max="1" step="0.05" value="${Number(settings.audioClarity ?? 0.3)}" />
            </div>
          </div>

          <div class="settings-row">
            <div>
              <div class="settings-label">默认声场拓宽（Mid-Side 立体声）</div>
              <div class="settings-hint">保持居中对白稳定不偏移，适度拓宽 BGM 与环境声场，当前 <strong class="tabular" id="set-audio-spatial-val">${Math.round(Number(settings.audioSpatial ?? 0.25) * 100)}%</strong></div>
            </div>
            <div class="settings-control">
              <input type="range" id="set-audio-spatial" class="range-slider" style="width:150px" min="0" max="1" step="0.05" value="${Number(settings.audioSpatial ?? 0.25)}" />
            </div>
          </div>

          <div class="settings-row">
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

      <!-- Playback & Bangumi -->
      <section class="settings-group">
        <h2 class="settings-group-title">播放体验与 Bangumi 元数据</h2>
        <div class="settings-card">
          <div class="settings-row">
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

          <div class="settings-row">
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

          <div class="settings-row">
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

          <div class="settings-row">
            <div>
              <div class="settings-label">跳过片头秒数（快捷键 S）</div>
              <div class="settings-hint">在播放器中按 S 键或点击浮现胶囊快速跳过 OP 的秒数</div>
            </div>
            <div class="settings-control">
              <input type="number" id="set-skip-op" class="input tabular" style="width:110px" min="10" max="300" value="${Number(settings.skipOpSeconds || 85)}" />
            </div>
          </div>

          <div class="settings-row">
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

          <div class="settings-row">
            <div>
              <div class="settings-label">自动跳过片尾秒数（0 为关闭）</div>
              <div class="settings-hint">距离本集结束剩余该秒数时提示并自动跳转下一集（如设为 85），0 表示不自动跳过</div>
            </div>
            <div class="settings-control">
              <input type="number" id="set-auto-skip-ed" class="input tabular" style="width:110px" min="0" max="240" value="${Number(settings.autoSkipEdSeconds || 0)}" />
            </div>
          </div>

          <div class="settings-row">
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

          <div class="settings-row">
            <div>
              <div class="settings-label">外挂字幕默认字号</div>
              <div class="settings-hint">支持 <code>.ass</code> / <code>.ssa</code> / <code>.srt</code> / <code>.vtt</code> 拖放加载与 GB18030 自动转码，播放器内按 <code>C</code> 开关，当前 <strong class="tabular" id="set-sub-font-val">${Number(settings.subtitleFontSize ?? 24)}px</strong></div>
            </div>
            <div class="settings-control">
              <input type="range" id="set-sub-font-size" class="range-slider" style="width:140px" min="16" max="44" step="1" value="${Number(settings.subtitleFontSize ?? 24)}" />
            </div>
          </div>

          <div class="settings-row">
            <div>
              <div class="settings-label">外挂字幕默认背景不透明度</div>
              <div class="settings-hint">设为 0% 呈现纯描边透明字幕，当前 <strong class="tabular" id="set-sub-bg-val">${Math.round(Number(settings.subtitleBgOpacity ?? 0.45) * 100)}%</strong></div>
            </div>
            <div class="settings-control">
              <input type="range" id="set-sub-bg-opacity" class="range-slider" style="width:140px" min="0" max="0.85" step="0.05" value="${Number(settings.subtitleBgOpacity ?? 0.45)}" />
            </div>
          </div>

          <div class="settings-row">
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

      <!-- Bangumi Two-Way Account Sync -->
      <section class="settings-group">
        <h2 class="settings-group-title">Bangumi 账号双向同步</h2>
        <div class="settings-card">
          <div class="settings-row">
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

          <div class="settings-row">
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

          <div class="settings-row">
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

          <div class="settings-row">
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

      <!-- Native macOS Keychain & iCloud Drive Sync -->
      <section class="settings-group">
        <h2 class="settings-group-title">原生安全与 iCloud 同步（macOS 钥匙串 & 跨 Mac 备份）</h2>
        <div class="settings-card">
          <div class="settings-row">
            <div>
              <div class="settings-label">
                使用 macOS 钥匙串（Keychain）加密托管敏感密钥
                <span class="tag ${formatKeychainBadge(keychainState).cls}" id="keychain-status-badge" style="margin-left:8px;font-weight:500">${escapeHtml(formatKeychainBadge(keychainState).text)}</span>
              </div>
              <div class="settings-hint" id="keychain-status-hint">${escapeHtml(formatKeychainHint(keychainState))}</div>
            </div>
            <div class="settings-control">
              <label class="switch">
                <input type="checkbox" id="set-use-keychain" ${keychainState?.enabled ? 'checked' : ''} ${!keychainState?.supported ? 'disabled' : ''} />
                <span class="switch-slider"></span>
              </label>
            </div>
          </div>

          <div class="settings-row" style="align-items:flex-start;flex-wrap:wrap">
            <div style="flex:1;min-width:260px">
              <div class="settings-label">
                iCloud Drive 跨设备备份与同步
                <span class="tag ${formatICloudBadge(icloudState).cls}" id="icloud-status-badge" style="margin-left:8px;font-weight:500">${escapeHtml(formatICloudBadge(icloudState).text)}</span>
              </div>
              <div class="settings-hint selectable" id="icloud-status-summary">${escapeHtml(formatICloudSummary(icloudState))}</div>
            </div>
            <div class="settings-control" style="flex-wrap:wrap">
              <button class="btn btn-primary btn-sm" id="btn-icloud-backup" ${!icloudState?.available ? 'disabled' : ''}>立即备份到 iCloud</button>
              <button class="btn btn-sm" id="btn-icloud-open-dir" ${!icloudState?.available ? 'disabled' : ''}>在 Finder 中打开</button>
            </div>
          </div>

          <div class="settings-row">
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

          <div class="settings-row">
            <div>
              <div class="settings-label">一并同步自定义动漫源插件（<code>.js</code>）</div>
              <div class="settings-hint">备份和恢复时同步用户目录下的自定义源脚本，换新 Mac 一键恢复全部源</div>
            </div>
            <div class="settings-control">
              <label class="switch">
                <input type="checkbox" id="set-icloud-sources" ${settings.icloudSyncCustomSources !== false ? 'checked' : ''} />
                <span class="switch-slider"></span>
              </label>
            </div>
          </div>

          <div class="settings-row">
            <div>
              <div class="settings-label">自定义云盘同步目录（可选）</div>
              <div class="settings-hint">留空默认使用 <code>~/Library/Mobile Documents/com~apple~CloudDocs/Animer</code>，也可指定 Dropbox / OneDrive 绝对路径</div>
            </div>
            <div class="settings-control">
              <input type="text" id="set-icloud-dir" class="input" placeholder="留空自动使用 macOS iCloud Drive" value="${escapeHtml(settings.icloudBackupDir || '')}" />
            </div>
          </div>

          <div class="settings-row">
            <div>
              <div class="settings-label">从 iCloud 快照智能合并恢复</div>
              <div class="settings-hint">按最新时间戳智能合并追番、观影热力图、历史进度与插件，保留本机密钥与路径，并先自动生成回滚快照</div>
            </div>
            <div class="settings-control" style="flex-wrap:wrap">
              <select id="set-icloud-snapshot" class="select" style="max-width:240px">${renderSnapshotOptions(icloudState)}</select>
              <button class="btn btn-sm" id="btn-icloud-restore" ${!icloudState?.available || !icloudState?.latestBackup ? 'disabled' : ''}>智能合并恢复</button>
            </div>
          </div>
        </div>
      </section>

      <!-- Local Data & Backup -->
      <section class="settings-group">
        <h2 class="settings-group-title">本地数据管理</h2>
        <div class="settings-card">
          <div class="settings-row">
            <div>
              <div class="settings-label">数据库位置（${escapeHtml(storageEngine)}）</div>
              <div class="settings-hint selectable"><code>${escapeHtml(dbPath)}</code>（更新软件不会影响追番、历史与已导入源）</div>
            </div>
          </div>

          <div class="settings-row">
            <div>
              <div class="settings-label">接口缓存与数据备份</div>
              <div class="settings-hint">可随时导出追番列表、观看历史与源状态为 JSON 文件（自动脱敏敏感密钥），或清空 API 缓存</div>
            </div>
            <div class="settings-control">
              <button class="btn btn-sm" id="clear-cache-btn">清空 API 缓存</button>
              <button class="btn btn-sm" id="export-data-btn">导出备份</button>
              <label class="btn btn-sm" style="cursor:pointer">
                导入备份
                <input type="file" id="import-data-input" accept=".json" style="display:none" />
              </label>
            </div>
          </div>

          <div class="settings-row">
            <div>
              <div class="settings-label">封面磁盘缓存（自动限额清理）</div>
              <div class="settings-hint tabular" id="diag-img-cache-desc">${escapeHtml(formatImgCacheHint(diagState))}</div>
            </div>
            <div class="settings-control">
              <button class="btn btn-sm" id="clear-img-cache-btn">清空封面缓存</button>
            </div>
          </div>

          <div class="settings-row">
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
    </div>
  `;

  // ---- Software Update UI Controller ----
  const statusDescEl = container.querySelector('#update-status-desc');
  const actionSlot = container.querySelector('#update-action-slot');

  function renderUpdateBox() {
    const s = updateState || {};
    const lastCheck = s.lastCheckedAt ? `上次检查：${formatRelativeTime(s.lastCheckedAt)}` : '点击「检查更新」或直接导入本地 .zip / .dmg 更新包';
    statusDescEl.textContent = s.message ? `${s.message}（${lastCheck}）` : lastCheck;

    const badge = document.getElementById('nav-update-badge');
    if (badge) badge.classList.toggle('hidden', s.status !== 'available' && !s.stagedReady);

    if (s.status === 'downloading' || s.status === 'staging') {
      actionSlot.innerHTML = `
        <div class="settings-row" style="flex-direction:column;align-items:stretch;gap:8px;background:rgba(10,132,255,0.06)">
          <div style="display:flex;justify-content:space-between;font-size:12.5px">
            <span>${escapeHtml(s.message || '正在处理更新包…')}</span>
            <span class="tabular">${s.progress || 0}%${s.totalBytes ? ` · ${formatBytes(s.downloadedBytes)} / ${formatBytes(s.totalBytes)}` : ''}</span>
          </div>
          <div class="progress-track" style="margin:0"><div class="progress-fill" style="width:${s.progress || 15}%"></div></div>
        </div>
      `;
      return;
    }

    if (s.stagedReady) {
      actionSlot.innerHTML = `
        <div class="settings-row" style="background:rgba(48,209,88,0.08)">
          <div>
            <div class="settings-label" style="color:var(--green)">
              更新包已就绪${s.stagedVersion ? `：v${escapeHtml(s.stagedVersion)}` : ''}（${escapeHtml(s.stagedSource || '本地更新包')}）
              ${s.stagedSha256Verified ? '<span class="tag tag-ok" style="margin-left:6px">SHA-256 已校验</span>' : ''}
            </div>
            <div class="settings-hint">点击右侧按钮将自动备份旧版本、原子替换应用并重新启动，你的追番与源配置完整保留。</div>
          </div>
          <div class="settings-control">
            <button class="btn btn-primary btn-sm" id="btn-apply-staged-update">立即替换并重启</button>
          </div>
        </div>
      `;
      actionSlot.querySelector('#btn-apply-staged-update')?.addEventListener('click', async (e) => {
        const btn = e.currentTarget;
        btn.disabled = true;
        btn.textContent = '正在替换并重启…';
        try {
          const res = await api.applyUpdate();
          showToast(res.message || '正在应用更新并重启 Animer…', { duration: 8000 });
        } catch (err) {
          showToast(`应用更新失败：${err.message}`, { duration: 5000 });
          btn.disabled = false;
          btn.textContent = '立即替换并重启';
        }
      });
      return;
    }

    if (s.status === 'available' && s.latest) {
      actionSlot.innerHTML = `
        <div class="settings-row" style="flex-direction:column;align-items:stretch;gap:10px;background:rgba(10,132,255,0.07)">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap">
            <div>
              <div class="settings-label" style="color:var(--accent-text)">发现新版本 v${escapeHtml(s.latest.version)}</div>
              <div class="settings-hint">
                安装包：<code>${escapeHtml(s.latest.assetName || '自动匹配')}</code>
                ${s.latest.assetSize ? ` · ${formatBytes(s.latest.assetSize)}` : ''}
                ${s.latest.sha256 ? ' · <span class="tag tag-ok" style="padding:1px 6px;font-size:10.5px">SHA-256 校验</span>' : ''}
              </div>
            </div>
            <div style="display:flex;gap:8px">
              ${s.latest.htmlUrl ? `<a class="btn btn-sm" href="${escapeHtml(s.latest.htmlUrl)}" target="_blank" rel="noreferrer">查看发布页</a>` : ''}
              <button class="btn btn-primary btn-sm" id="btn-download-update">一键下载并准备替换</button>
            </div>
          </div>
          ${
            s.latest.notes
              ? `<pre class="selectable" style="margin:0;padding:10px 12px;border-radius:8px;background:rgba(0,0,0,0.28);border:1px solid var(--border-hairline);font-family:var(--font-sans);font-size:12.5px;color:var(--text-secondary);white-space:pre-wrap;max-height:140px;overflow-y:auto">${escapeHtml(s.latest.notes)}</pre>`
              : ''
          }
        </div>
      `;

      actionSlot.querySelector('#btn-download-update')?.addEventListener('click', async () => {
        updateState = { ...updateState, status: 'downloading', progress: 5, message: '正在连接并下载更新包…' };
        renderUpdateBox();
        const poll = setInterval(async () => {
          try {
            updateState = await api.getUpdateStatus();
            renderUpdateBox();
          } catch {
            // ignore poll error
          }
        }, 400);
        try {
          updateState = await api.downloadUpdate({});
          showToast('更新包下载并校验完成，点击「立即替换并重启」即可生效');
        } catch (err) {
          updateState = await api.getUpdateStatus().catch(() => ({ ...updateState, status: 'error', error: err.message }));
          showToast(`下载失败：${err.message}`, { duration: 4800 });
        } finally {
          clearInterval(poll);
          renderUpdateBox();
        }
      });
      return;
    }

    if (s.status === 'error' && s.error) {
      actionSlot.innerHTML = `
        <div class="settings-row" style="background:rgba(255,69,58,0.07)">
          <div style="font-size:12.5px;color:#ff8982">${escapeHtml(s.error)}</div>
        </div>
      `;
      return;
    }

    actionSlot.innerHTML = '';
  }

  renderUpdateBox();

  container.querySelector('#btn-check-update').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    btn.textContent = '检查中…';
    try {
      const repo = container.querySelector('#set-update-repo').value.trim();
      const mirrorPrefix = container.querySelector('#set-update-mirror').value.trim();
      const manifestUrl = container.querySelector('#set-update-manifest').value.trim();
      await api.updateSettings({ updateRepo: repo, updateMirrorPrefix: mirrorPrefix, updateManifestUrl: manifestUrl });
      updateState = await api.checkUpdate({ repo, mirrorPrefix, manifestUrl });
      renderUpdateBox();
      if (updateState.status === 'available') {
        showToast(`发现新版本 v${updateState.latest.version}`);
      } else if (updateState.status === 'up_to_date') {
        showToast(`当前已是最新版本 v${updateState.currentVersion}`);
      }
    } catch (err) {
      showToast(`检查更新失败：${err.message}`);
    } finally {
      btn.disabled = false;
      btn.textContent = '检查更新';
    }
  });

  container.querySelector('#input-local-update-pkg').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    updateState = { ...updateState, status: 'staging', progress: 40, message: `正在上传并校验 ${file.name}…` };
    renderUpdateBox();
    try {
      updateState = await api.uploadUpdatePackage(file);
      showToast(`已校验 ${file.name}，点击「立即替换并重启」即可完成更新`);
    } catch (err) {
      updateState = { ...updateState, status: 'error', error: err.message, message: `本地更新包校验失败：${err.message}` };
      showToast(`本地更新包无效：${err.message}`, { duration: 4800 });
    } finally {
      e.target.value = '';
      renderUpdateBox();
    }
  });

  // ---- Global Danmaku Shield Rules Editor ----
  const shieldListEl = container.querySelector('#set-shield-list');
  const shieldInputEl = container.querySelector('#set-shield-input');

  function renderShieldList() {
    if (!shieldListEl) return;
    if (shieldRules.length === 0) {
      shieldListEl.innerHTML = `<span style="font-size:12px;color:var(--text-tertiary)">暂无屏蔽规则（示例：输入「剧透」或 <code>/^第一$/</code>）</span>`;
      return;
    }
    shieldListEl.innerHTML = shieldRules
      .map(
        (rule) => `
        <span class="dmk-chip">
          <span>${escapeHtml(rule)}</span>
          <span class="dmk-chip-x" data-set-shield-del="${escapeHtml(rule)}" title="移除">×</span>
        </span>`
      )
      .join('');
    shieldListEl.querySelectorAll('[data-set-shield-del]').forEach((x) => {
      x.addEventListener('click', async () => {
        const target = x.getAttribute('data-set-shield-del');
        shieldRules = shieldRules.filter((r) => r !== target);
        renderShieldList();
        await api.updateSettings({ danmakuShieldRules: shieldRules }).catch(() => {});
      });
    });
  }
  renderShieldList();

  const handleAddShield = async () => {
    const val = (shieldInputEl?.value || '').trim();
    if (!val) return;
    if (shieldRules.includes(val)) {
      showToast('该屏蔽规则已存在');
      return;
    }
    shieldRules = [val, ...shieldRules];
    shieldInputEl.value = '';
    renderShieldList();
    await api.updateSettings({ danmakuShieldRules: shieldRules }).catch(() => {});
    showToast(`已添加屏蔽规则：${val}`);
  };
  container.querySelector('#set-shield-add-btn')?.addEventListener('click', handleAddShield);
  shieldInputEl?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      handleAddShield();
    }
  });

  container.querySelector('#set-sr-strength')?.addEventListener('input', (e) => {
    const lbl = container.querySelector('#set-sr-strength-val');
    if (lbl) lbl.textContent = `${Math.round(Number(e.target.value) * 100)}%`;
  });
  container.querySelector('#set-sr-denoise')?.addEventListener('input', (e) => {
    const lbl = container.querySelector('#set-sr-denoise-val');
    if (lbl) lbl.textContent = `${Math.round(Number(e.target.value) * 100)}%`;
  });
  container.querySelector('#set-audio-boost')?.addEventListener('input', (e) => {
    const lbl = container.querySelector('#set-audio-boost-val');
    if (lbl) lbl.textContent = `${Math.round(Number(e.target.value) * 100)}%`;
  });
  container.querySelector('#set-audio-clarity')?.addEventListener('input', (e) => {
    const lbl = container.querySelector('#set-audio-clarity-val');
    if (lbl) lbl.textContent = `${Math.round(Number(e.target.value) * 100)}%`;
  });
  container.querySelector('#set-audio-spatial')?.addEventListener('input', (e) => {
    const lbl = container.querySelector('#set-audio-spatial-val');
    if (lbl) lbl.textContent = `${Math.round(Number(e.target.value) * 100)}%`;
  });
  container.querySelector('#set-sub-font-size')?.addEventListener('input', (e) => {
    const lbl = container.querySelector('#set-sub-font-val');
    if (lbl) lbl.textContent = `${Number(e.target.value)}px`;
  });
  container.querySelector('#set-sub-bg-opacity')?.addEventListener('input', (e) => {
    const lbl = container.querySelector('#set-sub-bg-val');
    if (lbl) lbl.textContent = `${Math.round(Number(e.target.value) * 100)}%`;
  });

  // ---- Save Settings & Other Controls ----
  container.querySelector('#save-settings-btn').addEventListener('click', async () => {
    try {
      const nextAudioMode = container.querySelector('#set-audio-mode').value || 'anime';
      const audioModeChanged = nextAudioMode !== (settings.audioMode || 'anime');
      const presetForMode = AUDIO_PRESET_MAP[nextAudioMode];
      const audioPatch = {
        audioMode: nextAudioMode,
        audioLoudnessNorm: container.querySelector('#set-audio-norm').checked,
        audioBoost: Number(container.querySelector('#set-audio-boost').value ?? 1.0),
        audioClarity: Number(container.querySelector('#set-audio-clarity').value ?? 0.3),
        audioSpatial: Number(container.querySelector('#set-audio-spatial').value ?? 0.25),
        audioExternalSync: container.querySelector('#set-audio-ext-sync').checked,
      };
      if (audioModeChanged && presetForMode) {
        audioPatch.audioEqGains = [...presetForMode.eq];
        audioPatch.audioEqCustomized = false;
      }

      await api.updateSettings({
        autoCheckUpdates: container.querySelector('#set-auto-update').checked,
        updateRepo: container.querySelector('#set-update-repo').value.trim() || 'XYPKQ896/animer',
        updateMirrorPrefix: container.querySelector('#set-update-mirror').value.trim(),
        updateManifestUrl: container.querySelector('#set-update-manifest').value.trim(),
        danmakuProvider: container.querySelector('#set-danmaku-provider').value || 'auto',
        danmakuSourceBilibili: container.querySelector('#set-dmk-src-bili').checked,
        danmakuSourceAnimeko: container.querySelector('#set-dmk-src-animeko').checked,
        danmakuSourceTencent: container.querySelector('#set-dmk-src-tencent').checked,
        danmakuSourceIqiyi: container.querySelector('#set-dmk-src-iqiyi').checked,
        danmakuSourceGamer: container.querySelector('#set-dmk-src-gamer').checked,
        danmakuSourceDandan: container.querySelector('#set-dmk-src-dandan').checked,
        danmakuChConvert: Number(container.querySelector('#set-dmk-chconvert').value ?? 1),
        danmakuMerge: container.querySelector('#set-dmk-merge').checked,
        danmakuShieldRules: shieldRules,
        dandanplayBaseUrl: container.querySelector('#set-dandan-url').value.trim() || 'https://api.dandanplay.net',
        dandanplayAppId: container.querySelector('#set-dandan-appid').value.trim(),
        dandanplayAppSecret: container.querySelector('#set-dandan-secret').value.trim(),
        iinaPath: container.querySelector('#set-iina-path').value.trim(),
        mpvPath: container.querySelector('#set-mpv-path').value.trim(),
        externalPlayerMode: container.querySelector('#set-ext-mode').value,
        superResMode: container.querySelector('#set-sr-mode').value || 'off',
        superResStrength: Number(container.querySelector('#set-sr-strength').value ?? 0.65),
        superResDenoise: Number(container.querySelector('#set-sr-denoise').value ?? 0.35),
        superResExternalSync: container.querySelector('#set-sr-ext-sync').checked,
        ...audioPatch,
        autoSourceFailover: container.querySelector('#set-auto-failover').checked,
        autoTrackFavorites: container.querySelector('#set-auto-track-fav').checked,
        playerPlaybackRate: Number(container.querySelector('#set-default-speed').value || 1.0),
        skipOpSeconds: Math.max(10, Math.min(300, Number(container.querySelector('#set-skip-op').value || 85))),
        showSkipOpPill: container.querySelector('#set-show-skip-op-pill').checked,
        autoSkipEdSeconds: Math.max(0, Math.min(240, Number(container.querySelector('#set-auto-skip-ed').value || 0))),
        useCdnHlsFallback: container.querySelector('#set-cdn-hls').checked,
        subtitleFontSize: Number(container.querySelector('#set-sub-font-size')?.value ?? 24),
        subtitleBgOpacity: Number(container.querySelector('#set-sub-bg-opacity')?.value ?? 0.45),
        subtitleExternalSync: container.querySelector('#set-sub-ext-sync')?.checked !== false,
        bangumiToken: container.querySelector('#set-bgm-token').value.trim(),
        bangumiAutoSync: Boolean(container.querySelector('#set-bgm-auto-sync')?.checked),
        bangumiSyncEpisodes: container.querySelector('#set-bgm-sync-eps')?.checked !== false,
        icloudAutoBackup: Boolean(container.querySelector('#set-icloud-auto')?.checked),
        icloudSyncCustomSources: container.querySelector('#set-icloud-sources')?.checked !== false,
        icloudBackupDir: container.querySelector('#set-icloud-dir')?.value.trim() || '',
      });
      // Refresh Keychain & iCloud status indicators after settings save
      const [nextKc, nextIc] = await Promise.all([
        api.getKeychainStatus().catch(() => keychainState),
        api.getICloudStatus().catch(() => icloudState),
      ]);
      updateKeychainUI(nextKc);
      updateICloudUI(nextIc);
      showToast('设置已保存至本地数据库');
    } catch (err) {
      showToast(`保存失败：${err.message}`);
    }
  });

  container.querySelector('#test-dandan-btn').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      await api.updateSettings({
        danmakuProvider: container.querySelector('#set-danmaku-provider').value || 'auto',
        danmakuChConvert: Number(container.querySelector('#set-dmk-chconvert').value ?? 1),
        dandanplayBaseUrl: container.querySelector('#set-dandan-url').value.trim() || 'https://api.dandanplay.net',
        dandanplayAppId: container.querySelector('#set-dandan-appid').value.trim(),
        dandanplayAppSecret: container.querySelector('#set-dandan-secret').value.trim(),
      });
      const res = await api.testDanmaku();
      showToast(`${res.ok ? '成功' : '失败'}：${res.message}`, { duration: 4200 });
    } catch (err) {
      showToast(`测试出错：${err.message}`);
    } finally {
      btn.disabled = false;
    }
  });

  const updateBgmStatusBadge = (me) => {
    bgmMeState = me;
    const badge = container.querySelector('#bgm-account-status');
    if (badge) {
      badge.className = `tag ${me?.connected ? 'tag-ok' : me?.configured ? 'tag-gold' : ''}`;
      badge.textContent = formatBgmAccountStatus(me);
    }
  };

  const updateKeychainUI = (kc) => {
    keychainState = kc;
    const badge = container.querySelector('#keychain-status-badge');
    const hint = container.querySelector('#keychain-status-hint');
    const chk = container.querySelector('#set-use-keychain');
    const meta = formatKeychainBadge(kc);
    if (badge) {
      badge.className = `tag ${meta.cls}`;
      badge.textContent = meta.text;
    }
    if (hint) hint.textContent = formatKeychainHint(kc);
    if (chk) {
      chk.checked = Boolean(kc?.enabled);
      chk.disabled = !kc?.supported;
    }
  };

  const updateICloudUI = (ic) => {
    icloudState = ic;
    const badge = container.querySelector('#icloud-status-badge');
    const summary = container.querySelector('#icloud-status-summary');
    const sel = container.querySelector('#set-icloud-snapshot');
    const btnBackup = container.querySelector('#btn-icloud-backup');
    const btnOpen = container.querySelector('#btn-icloud-open-dir');
    const btnRestore = container.querySelector('#btn-icloud-restore');
    const meta = formatICloudBadge(ic);
    if (badge) {
      badge.className = `tag ${meta.cls}`;
      badge.textContent = meta.text;
    }
    if (summary) summary.textContent = formatICloudSummary(ic);
    if (sel) sel.innerHTML = renderSnapshotOptions(ic);
    if (btnBackup) btnBackup.disabled = !ic?.available;
    if (btnOpen) btnOpen.disabled = !ic?.available;
    if (btnRestore) btnRestore.disabled = !ic?.available || !ic?.latestBackup;
  };

  container.querySelector('#set-use-keychain')?.addEventListener('change', async (e) => {
    const chk = e.currentTarget;
    const want = chk.checked;
    chk.disabled = true;
    try {
      const next = await api.setKeychainEnabled(want);
      updateKeychainUI(next);
      showToast(
        next.enabled
          ? `已启用 macOS 钥匙串托管${next.storedKeys?.length ? `（已迁移 ${next.storedKeys.length} 项密钥，SQLite 明文已清除）` : ''}`
          : '已关闭钥匙串托管，敏感密钥已安全回迁至本地数据库',
        { duration: 4200 }
      );
    } catch (err) {
      chk.checked = !want;
      showToast(`切换钥匙串托管失败：${err.message}`, { duration: 4800 });
    } finally {
      chk.disabled = !keychainState?.supported;
    }
  });

  container.querySelector('#btn-icloud-backup')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    btn.textContent = '备份中…';
    try {
      await api.updateSettings({
        icloudAutoBackup: Boolean(container.querySelector('#set-icloud-auto')?.checked),
        icloudSyncCustomSources: container.querySelector('#set-icloud-sources')?.checked !== false,
        icloudBackupDir: container.querySelector('#set-icloud-dir')?.value.trim() || '',
      });
      const res = await api.backupToICloud();
      if (res.status) updateICloudUI(res.status);
      showToast(
        `iCloud 备份完成：追番 ${res.counts?.favorites || 0} 部、历史 ${res.counts?.watchHistory || 0} 条、插件 ${res.counts?.customSources || 0} 个`,
        { duration: 4600 }
      );
    } catch (err) {
      showToast(`iCloud 备份失败：${err.message}`, { duration: 4800 });
    } finally {
      btn.textContent = '立即备份到 iCloud';
      btn.disabled = !icloudState?.available;
    }
  });

  container.querySelector('#btn-icloud-restore')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    const snapName = container.querySelector('#set-icloud-snapshot')?.value || '';
    btn.disabled = true;
    btn.textContent = '恢复中…';
    try {
      const res = await api.restoreFromICloud({ snapshotName: snapName, mode: 'merge' });
      if (res.status) updateICloudUI(res.status);
      const r = res.restored || {};
      showToast(
        `已从 ${res.deviceName || '云端'} 智能合并恢复：更新追番 ${r.favorites || 0} 部、进度 ${r.watchHistory || 0} 条、插件 ${r.customSources || 0} 个`,
        { duration: 5000 }
      );
    } catch (err) {
      showToast(`iCloud 恢复失败：${err.message}`, { duration: 5000 });
    } finally {
      btn.textContent = '智能合并恢复';
      btn.disabled = !icloudState?.available || !icloudState?.latestBackup;
    }
  });

  container.querySelector('#btn-icloud-open-dir')?.addEventListener('click', async () => {
    try {
      const res = await api.openICloudDir();
      if (!res.ok) showToast(res.message || '无法打开同步目录');
    } catch (err) {
      showToast(`打开目录失败：${err.message}`);
    }
  });

  container.querySelector('#test-bgm-btn').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      const tokenVal = container.querySelector('#set-bgm-token').value.trim();
      await api.updateSettings({ bangumiToken: tokenVal });
      if (tokenVal) {
        const me = await api.getBangumiMe(true);
        updateBgmStatusBadge(me);
        if (me.connected && me.user) {
          showToast(`Bangumi 账号验证成功：${me.user.nickname || me.user.username} (@${me.user.username})`, { duration: 4000 });
        } else {
          showToast(me.error || 'Bangumi Token 验证失败', { duration: 4500 });
        }
      } else {
        updateBgmStatusBadge({ configured: false, connected: false, user: null });
        const res = await api.testBangumi();
        showToast(`${res.ok ? '公开接口正常' : '连接异常'}：${res.message} (${res.latencyMs}ms)`);
      }
    } catch (err) {
      showToast(`验证出错：${err.message}`);
    } finally {
      btn.disabled = false;
    }
  });

  const runBgmSync = async (direction, btn) => {
    const origText = btn.textContent;
    btn.disabled = true;
    btn.textContent = '同步中…';
    try {
      await api.updateSettings({
        bangumiToken: container.querySelector('#set-bgm-token').value.trim(),
        bangumiAutoSync: Boolean(container.querySelector('#set-bgm-auto-sync')?.checked),
        bangumiSyncEpisodes: container.querySelector('#set-bgm-sync-eps')?.checked !== false,
      });
      const res = await api.syncBangumi(direction);
      updateBgmStatusBadge({ configured: true, connected: true, user: res.user });
      const hintEl = container.querySelector('#bgm-last-sync-hint');
      if (hintEl) hintEl.textContent = formatBgmLastSync(res.syncedAt, res.user?.username);
      const summary = [
        res.pulled ? `新增 ${res.pulled} 部` : '',
        res.updatedLocal ? `更新 ${res.updatedLocal} 部` : '',
        res.pushed ? `推送 ${res.pushed} 部` : '',
        res.pushedEpisodes ? `点格子 ${res.pushedEpisodes} 集` : '',
      ]
        .filter(Boolean)
        .join('、') || '本地与 Bangumi 已完全一致';
      showToast(`Bangumi 同步成功（@${res.user?.nickname || res.user?.username}）：${summary}`, { duration: 4800 });
    } catch (err) {
      showToast(`Bangumi 同步失败：${err.message}`, { duration: 5000 });
    } finally {
      btn.disabled = false;
      btn.textContent = origText;
    }
  };
  container.querySelector('#btn-bgm-sync-both')?.addEventListener('click', (e) => runBgmSync('both', e.currentTarget));
  container.querySelector('#btn-bgm-sync-pull')?.addEventListener('click', (e) => runBgmSync('pull', e.currentTarget));
  container.querySelector('#btn-bgm-sync-push')?.addEventListener('click', (e) => runBgmSync('push', e.currentTarget));

  container.querySelector('#clear-cache-btn').addEventListener('click', async () => {
    await api.clearCache();
    diagState = await api.getDiagnostics(160).catch(() => diagState);
    const imgDesc = container.querySelector('#diag-img-cache-desc');
    if (imgDesc) imgDesc.textContent = formatImgCacheHint(diagState);
    showToast('已清空 Bangumi、弹幕与封面缓存');
  });

  container.querySelector('#clear-img-cache-btn')?.addEventListener('click', async () => {
    await api.clearCache('image:');
    diagState = await api.getDiagnostics(160).catch(() => diagState);
    const imgDesc = container.querySelector('#diag-img-cache-desc');
    if (imgDesc) imgDesc.textContent = formatImgCacheHint(diagState);
    showToast('已清空本地封面磁盘缓存');
  });

  container.querySelector('#open-logs-dir-btn')?.addEventListener('click', async () => {
    try {
      const res = await api.openLogsDir();
      if (!res.ok) showToast(res.message || '无法打开日志目录');
    } catch (err) {
      showToast(`打开日志目录失败：${err.message}`);
    }
  });

  container.querySelector('#view-logs-btn')?.addEventListener('click', async () => {
    try {
      const diag = await api.getDiagnostics(220);
      diagState = diag;
      const logDesc = container.querySelector('#diag-log-desc');
      if (logDesc) logDesc.textContent = formatLogHint(diag);
      const logText = (diag.recentLogs && diag.recentLogs.length > 0)
        ? diag.recentLogs.join('\n')
        : '（暂无运行日志记录）';

      openModal(
        `
        <div class="modal-header">
          <h3 class="modal-title">运行日志与诊断信息</h3>
          <button class="icon-btn" data-close-modal aria-label="关闭">✕</button>
        </div>
        <div class="modal-body" style="display:flex;flex-direction:column;gap:10px">
          <div style="display:flex;gap:8px;flex-wrap:wrap;font-size:12px;color:var(--text-secondary)">
            <span class="tag">v${escapeHtml(diag.version || '1.8.14')}</span>
            <span class="tag">${escapeHtml(diag.platform || '')} / ${escapeHtml(diag.arch || '')}</span>
            <span class="tag tabular">内存 ${diag.memoryRssMb || 0} MB</span>
            <span class="tag tabular">运行时长 ${diag.uptimeSec || 0}s</span>
          </div>
          <pre id="diag-log-viewer-pre" class="selectable" style="margin:0;padding:12px;border-radius:10px;background:rgba(0,0,0,0.42);border:1px solid var(--border-hairline);font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11.5px;line-height:1.5;color:#d6dce8;max-height:360px;overflow:auto;white-space:pre-wrap;word-break:break-all">${escapeHtml(logText)}</pre>
        </div>
        <div class="modal-footer" style="justify-content:space-between">
          <button class="btn btn-sm" id="modal-clear-logs-btn">清空日志</button>
          <div style="display:flex;gap:8px">
            <button class="btn btn-sm" id="modal-copy-logs-btn">复制日志</button>
            <button class="btn btn-sm" id="modal-download-logs-btn">导出 .log</button>
            <button class="btn btn-primary btn-sm" data-close-modal>关闭</button>
          </div>
        </div>
        `,
        {
          wide: true,
          onMount(root) {
            const pre = root.querySelector('#diag-log-viewer-pre');
            if (pre) pre.scrollTop = pre.scrollHeight;
            root.querySelector('#modal-copy-logs-btn')?.addEventListener('click', () => {
              navigator.clipboard?.writeText(pre?.textContent || '').then(
                () => showToast('已复制最近日志到剪贴板'),
                () => showToast('复制失败，请手动选中复制')
              );
            });
            root.querySelector('#modal-download-logs-btn')?.addEventListener('click', () => {
              const blob = new Blob([pre?.textContent || ''], { type: 'text/plain;charset=utf-8' });
              const url = URL.createObjectURL(blob);
              const a = document.createElement('a');
              a.href = url;
              a.download = `animer-diagnostics-${new Date().toISOString().slice(0, 10)}.log`;
              a.click();
              URL.revokeObjectURL(url);
            });
            root.querySelector('#modal-clear-logs-btn')?.addEventListener('click', async () => {
              await api.clearLogs();
              if (pre) pre.textContent = '（日志已清空）';
              diagState = await api.getDiagnostics(160).catch(() => diagState);
              const desc = container.querySelector('#diag-log-desc');
              if (desc) desc.textContent = formatLogHint(diagState);
              showToast('已清空运行日志');
            });
          },
        }
      );
    } catch (err) {
      showToast(`读取诊断日志失败：${err.message}`);
    }
  });

  container.querySelector('#export-data-btn').addEventListener('click', async () => {
    const bundle = await api.exportData();
    const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `animer-backup-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
    showToast('已导出本地备份文件');
  });

  container.querySelector('#import-data-input').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const bundle = JSON.parse(await file.text());
      await api.importData(bundle);
      showToast('备份导入成功');
      renderSettingsView(container);
    } catch (err) {
      showToast(`导入失败：${err.message}`);
    }
  });

  applyStagger(container, '.settings-group', { stepMs: 38, maxItems: 6, className: 'stagger-row' });
}
