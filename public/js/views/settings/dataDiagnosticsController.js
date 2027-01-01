import { api, escapeHtml } from '../../api.js';
import { openModal } from '../../components/modals.js';
import { showToast } from '../../components/toast.js';
import { formatApiCacheHint, formatImgCacheHint, formatLogHint } from './settingsSections.js';

export function bindDataDiagnosticsController({ container, initialDiag, fallbackVersion, onReloadView }) {
  let diagState = initialDiag;

  container.querySelector('#clear-cache-btn')?.addEventListener('click', async () => {
    await api.clearCache();
    diagState = await api.getDiagnostics(160).catch(() => diagState);
    const imgDesc = container.querySelector('#diag-img-cache-desc');
    if (imgDesc) imgDesc.textContent = formatImgCacheHint(diagState);
    const apiDesc = container.querySelector('#diag-api-cache-desc');
    if (apiDesc) apiDesc.textContent = formatApiCacheHint(diagState);
    showToast('已清空 Bangumi、弹幕与封面缓存（观影报告题材数据已保留）');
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
      const logText =
        diag.recentLogs && diag.recentLogs.length > 0 ? diag.recentLogs.join('\n') : '（暂无运行日志记录）';

      openModal(
        `
        <div class="modal-header">
          <h3 class="modal-title">运行日志与诊断信息</h3>
          <button class="icon-btn" data-close-modal aria-label="关闭">✕</button>
        </div>
        <div class="modal-body" style="display:flex;flex-direction:column;gap:10px">
          <div style="display:flex;gap:8px;flex-wrap:wrap;font-size:12px;color:var(--text-secondary)">
            <span class="tag">v${escapeHtml(diag.version || fallbackVersion)}</span>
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

  container.querySelector('#export-data-btn')?.addEventListener('click', async () => {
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

  container.querySelector('#import-data-input')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const bundle = JSON.parse(await file.text());
      await api.importData(bundle);
      showToast('备份导入成功');
      if (typeof onReloadView === 'function') onReloadView();
    } catch (err) {
      showToast(`导入失败：${err.message}`);
    }
  });
}
