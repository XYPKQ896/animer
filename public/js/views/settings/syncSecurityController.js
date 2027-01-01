import { api } from '../../api.js';
import { showToast } from '../../components/toast.js';
import {
  formatBgmAccountStatus,
  formatBgmLastSync,
  formatICloudBadge,
  formatICloudSummary,
  formatKeychainBadge,
  formatKeychainHint,
  renderSnapshotOptions,
} from './settingsSections.js';

export function bindSyncSecurityController({
  container,
  initialBgmMe,
  initialKeychain,
  initialICloud,
}) {
  let bgmMeState = initialBgmMe;
  let keychainState = initialKeychain;
  let icloudState = initialICloud;

  function syncNavIndicator() {
    const dot = container.querySelector('#settings-nav-sync-dot');
    if (!dot) return;
    const active = Boolean(bgmMeState?.connected || keychainState?.enabled || icloudState?.available);
    dot.classList.toggle('hidden', !active);
  }

  function updateBgmStatusBadge(me) {
    bgmMeState = me;
    const badge = container.querySelector('#bgm-account-status');
    if (badge) {
      badge.className = `tag ${me?.connected ? 'tag-ok' : me?.configured ? 'tag-gold' : ''}`;
      badge.textContent = formatBgmAccountStatus(me);
    }
    syncNavIndicator();
  }

  function updateKeychainUI(kc) {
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
    syncNavIndicator();
  }

  function updateICloudUI(ic) {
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
    syncNavIndicator();
  }

  async function refreshNativeStatuses() {
    const [nextKc, nextIc] = await Promise.all([
      api.getKeychainStatus().catch(() => keychainState),
      api.getICloudStatus().catch(() => icloudState),
    ]);
    updateKeychainUI(nextKc);
    updateICloudUI(nextIc);
  }

  syncNavIndicator();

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
      const skippedScripts = Array.isArray(r.skippedScriptSources) ? r.skippedScriptSources.length : 0;
      const skipNote = skippedScripts > 0 ? `（已安全跳过 ${skippedScripts} 个未授权脚本源）` : '';
      showToast(
        `已从 ${res.deviceName || '云端'} 智能合并恢复：更新追番 ${r.favorites || 0} 部、进度 ${r.watchHistory || 0} 条、插件 ${r.customSources || 0} 个${skipNote}`,
        { duration: 5400 }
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

  container.querySelector('#test-bgm-btn')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      const tokenVal = container.querySelector('#set-bgm-token')?.value.trim() || '';
      await api.updateSettings({ bangumiToken: tokenVal });
      await refreshNativeStatuses();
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
        bangumiToken: container.querySelector('#set-bgm-token')?.value.trim() || '',
        bangumiAutoSync: Boolean(container.querySelector('#set-bgm-auto-sync')?.checked),
        bangumiSyncEpisodes: container.querySelector('#set-bgm-sync-eps')?.checked !== false,
      });
      const res = await api.syncBangumi(direction);
      updateBgmStatusBadge({ configured: true, connected: true, user: res.user });
      const hintEl = container.querySelector('#bgm-last-sync-hint');
      if (hintEl) hintEl.textContent = formatBgmLastSync(res.syncedAt, res.user?.username);
      const summary =
        [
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

  return {
    updateKeychainUI,
    updateICloudUI,
    refreshNativeStatuses,
  };
}
