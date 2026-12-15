import { api, escapeHtml } from '../api.js';
import { showToast } from '../components/toast.js';

export async function renderSettingsView(container) {
  const [{ settings, dataDir, dbPath, storageEngine }, extInfo] = await Promise.all([
    api.getSettings(),
    api.getExternalPlayers(),
  ]);

  const iina = extInfo.players?.iina || {};
  const mpv = extInfo.players?.mpv || {};

  container.innerHTML = `
    <div class="page-container" style="max-width:860px">
      <div class="page-header">
        <div>
          <h1 class="page-title">设置</h1>
          <p class="page-subtitle">配置弹弹play 开放弹幕网络、本机 IINA / mpv 联动与本地数据存储</p>
        </div>
        <button class="btn btn-primary btn-sm" id="save-settings-btn">保存更改</button>
      </div>

      <!-- Dandanplay Danmaku API -->
      <section class="settings-group">
        <h2 class="settings-group-title">独立弹幕服务（弹弹play 开放平台 API v2）</h2>
        <div class="settings-card">
          <div class="settings-row">
            <div>
              <div class="settings-label">API 服务器地址</div>
              <div class="settings-hint">默认官方地址 <code>https://api.dandanplay.net</code>，也支持自建兼容中继地址</div>
            </div>
            <div class="settings-control">
              <input type="text" id="set-dandan-url" class="input" value="${escapeHtml(settings.dandanplayBaseUrl || 'https://api.dandanplay.net')}" />
            </div>
          </div>

          <div class="settings-row">
            <div>
              <div class="settings-label">AppId</div>
              <div class="settings-hint">在 <a href="https://doc.dandanplay.com/open/" target="_blank" rel="noreferrer">弹弹play 开发者中心</a> 免费申请，采用 SHA-256 签名验证模式</div>
            </div>
            <div class="settings-control">
              <input type="text" id="set-dandan-appid" class="input" placeholder="填入 AppId" value="${escapeHtml(settings.dandanplayAppId || '')}" />
            </div>
          </div>

          <div class="settings-row">
            <div>
              <div class="settings-label">AppSecret</div>
              <div class="settings-hint">仅保存在本机 SQLite 中，用于生成请求签名 <code>X-Signature</code></div>
            </div>
            <div class="settings-control">
              <input type="password" id="set-dandan-secret" class="input" placeholder="填入 AppSecret" value="${escapeHtml(settings.dandanplayAppSecret || '')}" />
            </div>
          </div>

          <div class="settings-row">
            <div>
              <div class="settings-label">连通性验证</div>
              <div class="settings-hint">验证弹弹play 签名鉴权与自动匹配接口是否正常</div>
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
              <div class="settings-hint selectable"><code>${escapeHtml(dbPath)}</code>（数据目录：<code>${escapeHtml(dataDir)}</code>）</div>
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

  container.querySelector('#save-settings-btn').addEventListener('click', async () => {
    try {
      await api.updateSettings({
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
      // Save current credentials before testing
      await api.updateSettings({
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
