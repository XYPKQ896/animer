import { api, escapeHtml, formatRelativeTime } from '../../api.js';
import { showToast } from '../../components/toast.js';
import { formatBytes } from './settingsSections.js';

export function bindUpdateController({ container, initialUpdateStatus }) {
  let updateState = initialUpdateStatus || {};
  let activePoll = null;
  const statusDescEl = container.querySelector('#update-status-desc');
  const actionSlot = container.querySelector('#update-action-slot');

  function syncUpdateDots(s) {
    const hasPending = s.status === 'available' || Boolean(s.stagedReady);
    const sidebarBadge = document.getElementById('nav-update-badge');
    if (sidebarBadge) sidebarBadge.classList.toggle('hidden', !hasPending);
    const navDot = container.querySelector('#settings-nav-update-dot');
    if (navDot) navDot.classList.toggle('hidden', !hasPending);
  }

  function renderUpdateBox() {
    if (!statusDescEl || !actionSlot) return;
    const s = updateState || {};
    const lastCheck = s.lastCheckedAt
      ? `上次检查：${formatRelativeTime(s.lastCheckedAt)}`
      : '点击「检查更新」或直接导入本地 .zip / .dmg 更新包';
    statusDescEl.textContent = s.message ? `${s.message}（${lastCheck}）` : lastCheck;
    syncUpdateDots(s);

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
      const isDelta = s.latest.updateKind === 'delta';
      const startDownload = async (opts = {}) => {
        updateState = { ...updateState, status: 'downloading', progress: 5, message: '正在连接并下载更新包…' };
        renderUpdateBox();
        clearInterval(activePoll);
        activePoll = setInterval(async () => {
          try {
            updateState = await api.getUpdateStatus();
            renderUpdateBox();
          } catch {
            // ignore transient poll error
          }
        }, 400);
        try {
          updateState = await api.downloadUpdate(opts);
          showToast('更新包下载并校验完成，点击「立即替换并重启」即可生效');
        } catch (err) {
          updateState = await api.getUpdateStatus().catch(() => ({ ...updateState, status: 'error', error: err.message }));
          showToast(`下载失败：${err.message}`, { duration: 4800 });
        } finally {
          clearInterval(activePoll);
          activePoll = null;
          renderUpdateBox();
        }
      };

      actionSlot.innerHTML = `
        <div class="settings-row" style="flex-direction:column;align-items:stretch;gap:10px;background:rgba(10,132,255,0.07)">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap">
            <div>
              <div class="settings-label" style="color:var(--accent-text);display:flex;align-items:center;gap:8px;flex-wrap:wrap">
                <span>发现新版本 v${escapeHtml(s.latest.version)}</span>
                ${isDelta ? '<span class="tag tag-ok" style="font-size:11px">轻量增量热更新 · 免重下 40 MB 运行时</span>' : ''}
                ${!isDelta && s.latest.deltaBlockedReason === 'formal-signature' ? '<span class="tag tag-blue" style="font-size:11px">正式签名应用 · 自动使用完整包以保留公证与通知权限</span>' : ''}
              </div>
              <div class="settings-hint">
                安装包：<code>${escapeHtml(s.latest.assetName || '自动匹配')}</code>
                ${s.latest.assetSize ? ` · ${formatBytes(s.latest.assetSize)}` : ''}
                ${s.latest.sha256 ? ' · <span class="tag tag-ok" style="padding:1px 6px;font-size:10.5px">SHA-256 校验</span>' : ''}
              </div>
            </div>
            <div style="display:flex;gap:8px;flex-wrap:wrap">
              ${s.latest.htmlUrl ? `<a class="btn btn-sm" href="${escapeHtml(s.latest.htmlUrl)}" target="_blank" rel="noreferrer">查看发布页</a>` : ''}
              ${isDelta && s.latest.fullDownloadUrl ? `<button class="btn btn-sm" id="btn-download-full-update" title="下载包含完整 Node 运行时的安装包">改用完整包${s.latest.fullAssetSize ? ` (${formatBytes(s.latest.fullAssetSize)})` : ''}</button>` : ''}
              <button class="btn btn-primary btn-sm" id="btn-download-update">${isDelta ? '一键轻量更新' : '一键下载并准备替换'}</button>
            </div>
          </div>
          ${
            s.latest.notes
              ? `<pre class="selectable" style="margin:0;padding:10px 12px;border-radius:8px;background:rgba(0,0,0,0.28);border:1px solid var(--border-hairline);font-family:var(--font-sans);font-size:12.5px;color:var(--text-secondary);white-space:pre-wrap;max-height:140px;overflow-y:auto">${escapeHtml(s.latest.notes)}</pre>`
              : ''
          }
        </div>
      `;

      actionSlot.querySelector('#btn-download-update')?.addEventListener('click', () => startDownload({}));
      actionSlot.querySelector('#btn-download-full-update')?.addEventListener('click', () => startDownload({ preferFull: true }));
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

  container.querySelector('#btn-check-update')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    btn.textContent = '检查中…';
    try {
      const repo = container.querySelector('#set-update-repo')?.value.trim() || 'XYPKQ896/animer';
      const mirrorPrefix = container.querySelector('#set-update-mirror')?.value.trim() || '';
      const manifestUrl = container.querySelector('#set-update-manifest')?.value.trim() || '';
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

  container.querySelector('#input-local-update-pkg')?.addEventListener('change', async (e) => {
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

  return {
    destroy() {
      clearInterval(activePoll);
      activePoll = null;
    },
  };
}
