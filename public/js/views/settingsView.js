import { api, escapeHtml, formatRelativeTime } from '../api.js';
import { showToast } from '../components/toast.js';

function formatBytes(bytes) {
  const n = Number(bytes || 0);
  if (!n) return '';
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

export async function renderSettingsView(container) {
  const [{ settings, dataDir, dbPath, storageEngine }, extInfo, initialUpdateStatus] = await Promise.all([
    api.getSettings(),
    api.getExternalPlayers(),
    api.getUpdateStatus().catch(() => ({
      status: 'idle',
      currentVersion: '1.4.0',
      installMode: 'portable-dir',
      stagedReady: false,
    })),
  ]);

  const iina = extInfo.players?.iina || {};
  const mpv = extInfo.players?.mpv || {};
  let updateState = initialUpdateStatus;

  container.innerHTML = `
    <div class="page-container" style="max-width:860px">
      <div class="page-header">
        <div>
          <h1 class="page-title">设置</h1>
          <p class="page-subtitle">软件自动更新、B站公开弹幕 / 弹弹play 开放弹幕、本机 IINA / mpv 联动与本地数据存储</p>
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
                <span class="settings-label">当前版本 v${escapeHtml(updateState.currentVersion || '1.4.0')}</span>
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
              <input type="text" id="set-update-repo" class="input" placeholder="Ray1917/animer" value="${escapeHtml(settings.updateRepo || 'Ray1917/animer')}" />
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

      <!-- Danmaku Service (Bilibili Zero-Config + Dandanplay Open API v2) -->
      <section class="settings-group">
        <h2 class="settings-group-title">独立弹幕服务（B站公开弹幕 / 弹弹play API v2）</h2>
        <div class="settings-card">
          <div class="settings-row">
            <div>
              <div class="settings-label">弹幕来源模式</div>
              <div class="settings-hint">默认「智能自动」免配置即可自动匹配 B站公开弹幕；填入弹弹play 凭证后自动升级为多平台聚合弹幕</div>
            </div>
            <div class="settings-control">
              <select id="set-danmaku-provider" class="select">
                <option value="auto" ${(settings.danmakuProvider || 'auto') === 'auto' ? 'selected' : ''}>智能自动（免配置 B站 / 弹弹play）</option>
                <option value="bilibili" ${settings.danmakuProvider === 'bilibili' ? 'selected' : ''}>仅 B站公开弹幕（免配置）</option>
                <option value="dandanplay" ${settings.danmakuProvider === 'dandanplay' ? 'selected' : ''}>仅弹弹play / 自定义中继</option>
              </select>
            </div>
          </div>

          <div class="settings-row">
            <div>
              <div class="settings-label">弹弹play 服务器地址（可选）</div>
              <div class="settings-hint">默认官方地址 <code>https://api.dandanplay.net</code>，也支持自建兼容中继地址</div>
            </div>
            <div class="settings-control">
              <input type="text" id="set-dandan-url" class="input" value="${escapeHtml(settings.dandanplayBaseUrl || 'https://api.dandanplay.net')}" />
            </div>
          </div>

          <div class="settings-row">
            <div>
              <div class="settings-label">弹弹play AppId（可选）</div>
              <div class="settings-hint">不填也能用 B站公开弹幕；在 <a href="https://doc.dandanplay.com/open/" target="_blank" rel="noreferrer">弹弹play 开发者中心</a> 免费申请后可解锁 B站+巴哈姆特+弹弹聚合库</div>
            </div>
            <div class="settings-control">
              <input type="text" id="set-dandan-appid" class="input" placeholder="可选，留空自动使用 B站弹幕" value="${escapeHtml(settings.dandanplayAppId || '')}" />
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
              <div class="settings-hint">按当前弹幕模式实时测试 B站公开库或弹弹play 签名鉴权是否可用</div>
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

      <!-- Playback & Bangumi -->
      <section class="settings-group">
        <h2 class="settings-group-title">播放体验与 Bangumi 元数据</h2>
        <div class="settings-card">
          <div class="settings-row">
            <div>
              <div class="settings-label">跳过片头秒数（快捷键 S）</div>
              <div class="settings-hint">在播放器中按 S 键快速跳过 OP 的秒数</div>
            </div>
            <div class="settings-control">
              <input type="number" id="set-skip-op" class="input tabular" style="width:110px" min="10" max="300" value="${Number(settings.skipOpSeconds || 85)}" />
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
              <div class="settings-label">Bangumi Access Token（可选）</div>
              <div class="settings-hint">公开查询无需填写；如需访问受限条目可填入个人令牌</div>
            </div>
            <div class="settings-control">
              <input type="password" id="set-bgm-token" class="input" placeholder="可选" value="${escapeHtml(settings.bangumiToken || '')}" />
              <button class="btn btn-sm" id="test-bgm-btn">测试</button>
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
              <div class="settings-hint">可随时导出追番列表、观看历史与源状态为 JSON 文件，或清空 API 缓存</div>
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

  // ---- Save Settings & Other Controls ----
  container.querySelector('#save-settings-btn').addEventListener('click', async () => {
    try {
      await api.updateSettings({
        autoCheckUpdates: container.querySelector('#set-auto-update').checked,
        updateRepo: container.querySelector('#set-update-repo').value.trim() || 'Ray1917/animer',
        updateMirrorPrefix: container.querySelector('#set-update-mirror').value.trim(),
        updateManifestUrl: container.querySelector('#set-update-manifest').value.trim(),
        danmakuProvider: container.querySelector('#set-danmaku-provider').value || 'auto',
        dandanplayBaseUrl: container.querySelector('#set-dandan-url').value.trim() || 'https://api.dandanplay.net',
        dandanplayAppId: container.querySelector('#set-dandan-appid').value.trim(),
        dandanplayAppSecret: container.querySelector('#set-dandan-secret').value.trim(),
        iinaPath: container.querySelector('#set-iina-path').value.trim(),
        mpvPath: container.querySelector('#set-mpv-path').value.trim(),
        externalPlayerMode: container.querySelector('#set-ext-mode').value,
        skipOpSeconds: Math.max(10, Math.min(300, Number(container.querySelector('#set-skip-op').value || 85))),
        useCdnHlsFallback: container.querySelector('#set-cdn-hls').checked,
        bangumiToken: container.querySelector('#set-bgm-token').value.trim(),
      });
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

  container.querySelector('#test-bgm-btn').addEventListener('click', async () => {
    const res = await api.testBangumi();
    showToast(`${res.ok ? '连接正常' : '连接异常'}：${res.message} (${res.latencyMs}ms)`);
  });

  container.querySelector('#clear-cache-btn').addEventListener('click', async () => {
    await api.clearCache();
    showToast('已清空 Bangumi 与弹幕接口缓存');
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
}
