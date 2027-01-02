import { api, escapeHtml } from '../api.js';
import { icon } from './icons.js';
import { applyStagger, enhanceImageFade, initSlidingIndicator, prefersReducedMotion } from './motion.js';
import { showToast } from './toast.js';

const modalRoot = () => document.getElementById('modal-root');
let modalSessionId = 0;
let closeTimer = null;

export function closeModal() {
  const root = modalRoot();
  if (!root || root.classList.contains('hidden') || root.classList.contains('closing')) return;
  clearTimeout(closeTimer);
  const session = modalSessionId;

  if (prefersReducedMotion()) {
    root.classList.add('hidden');
    root.innerHTML = '';
    return;
  }

  root.classList.add('closing');
  closeTimer = setTimeout(() => {
    if (session !== modalSessionId) return;
    root.classList.remove('closing');
    root.classList.add('hidden');
    root.innerHTML = '';
  }, 170);
}

export function openModal(html, { wide = false, spotlight = false, onMount = null } = {}) {
  const root = modalRoot();
  if (!root) return;
  modalSessionId += 1;
  clearTimeout(closeTimer);
  root.classList.remove('closing');
  const cls = ['modal-card', wide ? 'wide' : '', spotlight ? 'spotlight-card' : ''].filter(Boolean).join(' ');
  root.innerHTML = `<div class="${cls}">${html}</div>`;
  root.classList.remove('hidden');

  const onBackdrop = (e) => {
    if (e.target === root) closeModal();
  };
  root.onclick = onBackdrop;
  root.querySelectorAll('[data-close-modal]').forEach((btn) => {
    btn.addEventListener('click', closeModal);
  });

  if (typeof onMount === 'function') {
    onMount(root);
  }
}

/**
 * macOS Spotlight-style Quick Search (Cmd+K).
 */
export function openQuickSearchModal(navigate) {
  openModal(
    `
    <div class="spotlight-input-wrap">
      <span style="color:var(--text-tertiary);display:inline-flex">${icon('search')}</span>
      <input type="text" id="spotlight-input" class="spotlight-input" placeholder="输入番剧中文名、原名或关键词，回车查看全部结果…" autocomplete="off" />
      <kbd>Esc</kbd>
    </div>
    <div class="spotlight-results" id="spotlight-results">
      <div style="padding:18px 12px;color:var(--text-tertiary);font-size:13px;text-align:center">
        直接输入关键词从 Bangumi 公开番剧库检索
      </div>
    </div>
    `,
    {
      spotlight: true,
      onMount(root) {
        const input = root.querySelector('#spotlight-input');
        const resultsEl = root.querySelector('#spotlight-results');
        input.focus();

        let timer = null;
        let lastReq = 0;

        const runSearch = async (q) => {
          const trimmed = q.trim();
          if (!trimmed) {
            resultsEl.innerHTML = `<div style="padding:18px 12px;color:var(--text-tertiary);font-size:13px;text-align:center">直接输入关键词从 Bangumi 公开番剧库检索</div>`;
            return;
          }
          const reqId = ++lastReq;
          resultsEl.innerHTML = `<div style="padding:18px;text-align:center;color:var(--text-secondary);font-size:13px">正在检索 Bangumi…</div>`;
          try {
            const res = await api.searchBangumi(trimmed, 'match', 10);
            if (reqId !== lastReq) return;
            if (!res.items || res.items.length === 0) {
              resultsEl.innerHTML = `<div style="padding:20px;text-align:center;color:var(--text-tertiary);font-size:13px">未找到与「${escapeHtml(trimmed)}」匹配的番剧</div>`;
              return;
            }
            api.rememberSubjectPreviews(res.items);
            resultsEl.innerHTML = res.items
              .map(
                (item) => `
                <div class="spotlight-item" data-anime-id="${escapeHtml(item.id)}">
                  <img class="spotlight-poster" src="${escapeHtml(item.cover || '/demo-upstream/posters/frieren.svg')}" alt="" decoding="async" />
                  <div style="min-width:0;flex:1">
                    <div style="font-size:13.5px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${escapeHtml(item.titleCn || item.title)}</div>
                    <div style="font-size:12px;color:var(--text-tertiary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${escapeHtml(item.title)} ${item.airDate ? '· ' + escapeHtml(item.airDate) : ''}</div>
                  </div>
                  ${item.score ? `<span class="tag tag-gold tabular">★ ${item.score.toFixed(1)}</span>` : ''}
                </div>`
              )
              .join('');

            resultsEl.querySelectorAll('.spotlight-item').forEach((row) => {
              row.addEventListener('click', () => {
                const id = row.getAttribute('data-anime-id');
                closeModal();
                navigate('detail', { id });
              });
            });
            applyStagger(resultsEl, '.spotlight-item', { stepMs: 20, maxItems: 10, className: 'stagger-row' });
            enhanceImageFade(resultsEl, '.spotlight-poster');
          } catch (err) {
            resultsEl.innerHTML = `<div style="padding:18px;text-align:center;color:#ff6961;font-size:13px">搜索失败：${escapeHtml(err.message)}</div>`;
          }
        };

        input.addEventListener('input', () => {
          clearTimeout(timer);
          timer = setTimeout(() => runSearch(input.value), 260);
        });

        input.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' && input.value.trim()) {
            const q = input.value.trim();
            closeModal();
            navigate('search', { q });
          }
        });
      },
    }
  );
}

/**
 * Keyboard Shortcuts Cheat Sheet Modal (?).
 */
export function openShortcutsModal() {
  const rows = [
    ['播放 / 暂停', 'Space / K'],
    ['快退 / 快进 5 秒', '← / →'],
    ['快退 / 快进 30 秒', 'Shift + ← / →'],
    ['快退 / 快进 10 秒', 'J / L'],
    ['跳过片头 (OP)', 'S'],
    ['音量增减', '↑ / ↓'],
    ['静音切换', 'M'],
    ['倍速减慢 / 加快', '[ / ]'],
    ['重置 1.0× 速度', '\\'],
    ['全屏切换', 'F'],
    ['画中画切换', 'I'],
    ['宽屏影院模式', 'W / T'],
    ['弹幕开关', 'D'],
    ['外挂字幕开关', 'C'],
    ['一键截图（写入剪贴板）', 'G'],
    ['切换截图模式（纯净 / 合成）', 'Shift + G'],
    ['超分辨率切换', 'U'],
    ['音质增强切换', 'A'],
    ['上一集 / 下一集', 'P / N'],
    ['打开设置', '⌘, / Ctrl+,'],
    ['返回 / 前进页面', '⌘[ / ⌘]'],
    ['窗口置顶（原生客户端）', '⌘⌥T'],
    ['重启本地服务（原生客户端）', '⌘⌥R'],
    ['快速搜索番剧', '⌘K / Ctrl+K'],
  ];

  openModal(
    `
    <div class="modal-header">
      <h3 class="modal-title">键盘快捷键</h3>
      <button class="icon-btn" data-close-modal aria-label="关闭">${icon('close')}</button>
    </div>
    <div class="modal-body">
      <div class="shortcuts-grid">
        ${rows
          .map(
            ([label, keys]) => `
            <div class="shortcut-row">
              <span style="color:var(--text-secondary)">${escapeHtml(label)}</span>
              <kbd>${escapeHtml(keys)}</kbd>
            </div>`
          )
          .join('')}
      </div>
    </div>
    <div class="modal-footer">
      <button class="btn btn-primary" data-close-modal>知道了</button>
    </div>
    `
  );
}

const SOURCE_TEMPLATES = {
  maccms: {
    fileName: 'custom-maccms.source.json',
    content: JSON.stringify(
      {
        id: 'custom-maccms',
        name: '自定义 MacCMS 源',
        version: '1.0.0',
        type: 'maccms',
        priority: 20,
        enabled: true,
        baseUrl: 'https://example-vod.com',
        apiUrl: 'https://example-vod.com/api.php/provide/vod/',
        preferM3u8: true,
        description: '填入兼容苹果 CMS JSON API 的站点即可直接使用',
        headers: {
          Referer: 'https://example-vod.com/',
        },
      },
      null,
      2
    ),
  },
  html: {
    fileName: 'custom-html.source.json',
    content: JSON.stringify(
      {
        id: 'custom-html',
        name: '自定义 HTML 规则源',
        version: '1.0.0',
        type: 'html-rule',
        priority: 30,
        enabled: true,
        baseUrl: 'https://example-anime.com',
        description: '声明式正则解析规则，支持自动嗅探 .m3u8 与 Referer 代理',
        headers: {
          Referer: 'https://example-anime.com/',
        },
        search: {
          url: 'https://example-anime.com/search?wd={{keyword}}',
          itemRegex: '<a[^>]+href="(/anime/\\d+)"[^>]*title="([^"]+)"',
          idGroup: 1,
          titleGroup: 2,
        },
        detail: {
          url: '{{baseUrl}}{{id}}',
          episodeRegex: '<a[^>]+href="(/play/[^"]+)"[^>]*>([^<]+)</a>',
          episodeUrlGroup: 1,
          episodeTitleGroup: 2,
        },
        stream: {
          mode: 'm3u8-sniff',
        },
      },
      null,
      2
    ),
  },
  kazumi: {
    fileName: 'custom-kazumi.source.json',
    content: JSON.stringify(
      {
        api: '5',
        type: 'anime',
        name: '自定义 Kazumi 规则',
        version: '1.0',
        muliSources: true,
        useWebview: true,
        useNativePlayer: true,
        usePost: false,
        userAgent: '',
        baseURL: 'https://example-anime.com/',
        searchURL: 'https://example-anime.com/search?wd=@keyword',
        searchList: "//div[@class='list']/div[@class='item']",
        searchName: '//a/text()',
        searchResult: '//a',
        chapterRoads: "//div[@class='playlist']",
        chapterResult: '//a',
        referer: 'https://example-anime.com/',
      },
      null,
      2
    ),
  },
  script: {
    fileName: 'custom-plugin.source.mjs',
    content: `export const manifest = {
  id: 'custom-js-source',
  name: '自定义 JS 插件源',
  version: '1.0.0',
  type: 'script',
  baseUrl: 'https://example-anime.com',
  priority: 15,
  enabled: true,
  description: '原生 ESM 插件，支持完全自定义的搜索与视频流解析逻辑',
  headers: { Referer: 'https://example-anime.com/' },
};

export async function search(keyword, ctx) {
  const resp = await ctx.fetch(\`\${manifest.baseUrl}/api/search?q=\${encodeURIComponent(keyword)}\`);
  const data = await resp.json();
  return (data.list || []).map((it) => ({
    id: String(it.id),
    title: it.title,
    cover: it.cover || '',
    remarks: it.remarks || '',
  }));
}

export async function getDetail(sourceAnimeId, ctx) {
  return {
    id: sourceAnimeId,
    title: sourceAnimeId,
    routes: [{ name: '默认线路', episodes: [] }],
  };
}

export async function resolveStream(episodeUrl) {
  return {
    url: episodeUrl,
    type: episodeUrl.includes('.m3u8') ? 'hls' : 'mp4',
    headers: manifest.headers,
  };
}
`,
  },
};

/**
 * Source Rule / JS Plugin Editor Modal.
 */
export function openSourceEditorModal({ fileName = '', content = '', readOnly = false, onSaved = null } = {}) {
  const isNew = !fileName;
  const initialFile = fileName || SOURCE_TEMPLATES.maccms.fileName;
  const initialContent = content || SOURCE_TEMPLATES.maccms.content;

  openModal(
    `
    <div class="modal-header">
      <h3 class="modal-title">${isNew ? '新建动漫源规则 / 插件' : `编辑源：${escapeHtml(fileName)}`}</h3>
      <button class="icon-btn" data-close-modal aria-label="关闭">${icon('close')}</button>
    </div>
    <div class="modal-body" style="display:flex;flex-direction:column;gap:12px">
      ${
        isNew
          ? `<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
               <span style="font-size:12.5px;color:var(--text-secondary)">选择模板：</span>
               <button class="btn btn-sm" data-tpl="maccms">MacCMS 规则</button>
               <button class="btn btn-sm" data-tpl="kazumi">Kazumi XPath 规则</button>
               <button class="btn btn-sm" data-tpl="html">HTML 正则规则</button>
               <button class="btn btn-sm" data-tpl="script">JS 脚本插件 (.mjs)</button>
             </div>`
          : ''
      }
      <div style="display:flex;flex-direction:column;gap:5px">
        <label style="font-size:12.5px;color:var(--text-secondary)">文件名（须以 <code>.source.json</code> 或 <code>.source.mjs</code> 结尾）</label>
        <input type="text" id="src-editor-filename" class="input" value="${escapeHtml(initialFile)}" ${readOnly ? 'readonly' : ''} />
      </div>
      <div style="display:flex;flex-direction:column;gap:5px">
        <label style="font-size:12.5px;color:var(--text-secondary)">规则 / 插件源码</label>
        <textarea id="src-editor-content" class="textarea" rows="18" spellcheck="false" ${readOnly ? 'readonly' : ''}>${escapeHtml(initialContent)}</textarea>
      </div>
      ${
        readOnly
          ? `<div class="banner banner-info" style="margin:0">内置演示源为只读参考，可复制代码并另存为自定义插件文件。</div>`
          : `<div id="src-script-risk-box" class="banner ${initialFile.endsWith('.source.mjs') ? '' : 'hidden'}" style="margin:0;display:flex;flex-direction:column;gap:8px">
               <div style="font-size:12.5px;line-height:1.5">
                 <strong>高权限脚本安全提示：</strong><code>.source.mjs</code> 将在本地 Node 进程中直接执行，拥有完整文件与网络访问权限（需先在「设置 → 账号与云同步」开启脚本源开关）。
               </div>
               <label style="display:flex;align-items:center;gap:8px;font-size:12.5px;cursor:pointer">
                 <input type="checkbox" id="src-editor-risk-confirm" />
                 <span>我已审阅脚本源码，确认其来源可信并了解 .source.mjs 具有本机进程权限</span>
               </label>
             </div>`
      }
    </div>
    <div class="modal-footer">
      <button class="btn" data-close-modal>取消</button>
      ${readOnly ? '' : `<button class="btn btn-primary" id="src-editor-save">保存并热加载</button>`}
    </div>
    `,
    {
      wide: true,
      onMount(root) {
        const nameInput = root.querySelector('#src-editor-filename');
        const codeInput = root.querySelector('#src-editor-content');
        const riskBox = root.querySelector('#src-script-risk-box');
        const riskChk = root.querySelector('#src-editor-risk-confirm');

        const syncRiskBox = ({ resetCheck = false } = {}) => {
          if (!riskBox) return;
          const isScript = String(nameInput?.value || '').trim().toLowerCase().endsWith('.source.mjs');
          riskBox.classList.toggle('hidden', !isScript);
          if (resetCheck && riskChk) riskChk.checked = false;
        };

        nameInput?.addEventListener('input', () => syncRiskBox({ resetCheck: false }));

        root.querySelectorAll('[data-tpl]').forEach((btn) => {
          btn.addEventListener('click', () => {
            const tpl = SOURCE_TEMPLATES[btn.getAttribute('data-tpl')];
            if (!tpl) return;
            nameInput.value = tpl.fileName;
            codeInput.value = tpl.content;
            syncRiskBox({ resetCheck: true });
          });
        });

        const saveBtn = root.querySelector('#src-editor-save');
        if (saveBtn) {
          saveBtn.addEventListener('click', async () => {
            const fileNameVal = nameInput.value.trim();
            const isScript = fileNameVal.toLowerCase().endsWith('.source.mjs');
            if (isScript && !riskChk?.checked) {
              showToast('请先勾选下方的脚本安全风险确认框再保存 .source.mjs', { duration: 4200 });
              return;
            }
            saveBtn.disabled = true;
            try {
              const res = await api.saveCustomSource(fileNameVal, codeInput.value, {
                confirmScriptRisk: Boolean(riskChk?.checked),
              });
              const errs = res.reloadResult?.errors || [];
              if (errs.length > 0) {
                showToast(`已保存，但加载时有警告：${errs[0].error}`, { duration: 4500 });
              } else {
                showToast(`已保存并热加载 ${res.fileName}`);
              }
              closeModal();
              if (typeof onSaved === 'function') onSaved(res.sources);
            } catch (err) {
              showToast(`保存失败：${err.message}`, { duration: 4600 });
            } finally {
              saveBtn.disabled = false;
            }
          });
        }
      },
    }
  );
}

/**
 * Community Rule Batch Importer Modal:
 * Supports Kazumi JSON / Base64 / index.json URL, TVBox / ZyPlayer MacCMS JSON/XML subscriptions, and Animer rules.
 */
export function openCommunityImportModal({ onImported = null } = {}) {
  let mode = 'paste'; // 'paste' | 'url' | 'file'
  let previewData = null;
  let selectedSet = new Set();

  openModal(
    `
    <div class="modal-header">
      <h3 class="modal-title">导入社区动漫源规则</h3>
      <button class="icon-btn" data-close-modal aria-label="关闭">${icon('close')}</button>
    </div>
    <div class="modal-body" style="display:flex;flex-direction:column;gap:14px">
      <div style="font-size:12.5px;color:var(--text-secondary);line-height:1.55">
        自动识别并转换 <strong>Kazumi 规则</strong>（XPath / API JSON、Base64 分享串、规则仓 <code>index.json</code>）、<strong>TVBox / ZyPlayer 订阅</strong>（MacCMS JSON / XML 接口）及 <strong>Animer 原生规则</strong>。
      </div>

      <div class="segmented" id="import-mode-tabs" style="align-self:flex-start">
        <button class="segmented-btn active" data-imp-mode="paste">粘贴 JSON / Base64</button>
        <button class="segmented-btn" data-imp-mode="url">订阅链接 (URL)</button>
        <button class="segmented-btn" data-imp-mode="file">上传本地文件</button>
      </div>

      <div id="import-input-paste">
        <textarea id="import-raw-text" class="textarea" rows="8" spellcheck="false" placeholder="粘贴 Kazumi 规则 JSON、Kazumi Base64 分享串、TVBox/ZyPlayer sites JSON 或规则数组…"></textarea>
      </div>

      <div id="import-input-url" class="hidden" style="display:flex;flex-direction:column;gap:6px">
        <input type="url" id="import-sub-url" class="input" placeholder="输入远程规则 JSON / Kazumi index.json / TVBox 订阅链接 (https://...)" />
        <span style="font-size:12px;color:var(--text-tertiary)">如填入 Kazumi 规则仓库的 <code>index.json</code> 地址，将自动拉取同目录下各子规则文件。</span>
      </div>

      <div id="import-input-file" class="hidden" style="display:flex;flex-direction:column;gap:8px">
        <label class="btn" style="justify-content:center;height:44px;border-style:dashed;cursor:pointer">
          ${icon('folder')} 选择本地 .json / .txt 规则文件
          <input type="file" id="import-file-picker" accept=".json,.txt" style="display:none" />
        </label>
        <div id="import-file-status" style="font-size:12px;color:var(--text-tertiary)">尚未选择文件</div>
      </div>

      <div style="display:flex;align-items:center;gap:10px">
        <button class="btn btn-primary btn-sm" id="btn-parse-import">解析预览</button>
        <span id="import-parse-status" style="font-size:12.5px;color:var(--text-secondary)"></span>
      </div>

      <div id="import-preview-box" class="hidden" style="display:flex;flex-direction:column;gap:10px;border-top:1px solid var(--border-hairline);padding-top:12px"></div>
    </div>
    <div class="modal-footer" style="justify-content:space-between;align-items:center">
      <label style="display:flex;align-items:center;gap:7px;font-size:12.5px;color:var(--text-secondary);cursor:pointer">
        <input type="checkbox" id="import-disable-demo" checked />
        导入后自动关闭「内置演示源」
      </label>
      <div style="display:flex;gap:8px">
        <button class="btn" data-close-modal>取消</button>
        <button class="btn btn-primary" id="btn-commit-import" disabled>确认导入</button>
      </div>
    </div>
    `,
    {
      wide: true,
      onMount(root) {
        const rawArea = root.querySelector('#import-raw-text');
        const urlInput = root.querySelector('#import-sub-url');
        const filePicker = root.querySelector('#import-file-picker');
        const fileStatus = root.querySelector('#import-file-status');
        const parseBtn = root.querySelector('#btn-parse-import');
        const parseStatus = root.querySelector('#import-parse-status');
        const previewBox = root.querySelector('#import-preview-box');
        const commitBtn = root.querySelector('#btn-commit-import');
        const disableDemoChk = root.querySelector('#import-disable-demo');
        let uploadedText = '';

        const updateModeUI = () => {
          root.querySelector('#import-input-paste').classList.toggle('hidden', mode !== 'paste');
          root.querySelector('#import-input-url').classList.toggle('hidden', mode !== 'url');
          root.querySelector('#import-input-file').classList.toggle('hidden', mode !== 'file');
        };

        const importTabsIndicator = initSlidingIndicator(root.querySelector('#import-mode-tabs'));

        root.querySelectorAll('#import-mode-tabs .segmented-btn').forEach((btn) => {
          btn.addEventListener('click', () => {
            mode = btn.getAttribute('data-imp-mode');
            root.querySelectorAll('#import-mode-tabs .segmented-btn').forEach((b) => b.classList.remove('active'));
            btn.classList.add('active');
            importTabsIndicator.sync(true);
            updateModeUI();
          });
        });

        filePicker.addEventListener('change', async (e) => {
          const f = e.target.files?.[0];
          if (!f) return;
          uploadedText = await f.text();
          fileStatus.textContent = `已读取 ${f.name}（${(f.size / 1024).toFixed(1)} KB），点击「解析预览」继续`;
          parseBtn.click();
        });

        const updateCommitBtn = () => {
          commitBtn.disabled = selectedSet.size === 0;
          commitBtn.textContent = selectedSet.size > 0 ? `确认导入 (${selectedSet.size} 条)` : '确认导入';
        };

        const renderPreview = () => {
          if (!previewData) {
            previewBox.classList.add('hidden');
            updateCommitBtn();
            return;
          }
          previewBox.classList.remove('hidden');
          const items = previewData.items || [];
          const skipped = previewData.skipped || [];

          previewBox.innerHTML = `
            <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px">
              <div style="display:flex;align-items:center;gap:8px">
                <span class="tag tag-blue">${escapeHtml(previewData.detectedFormat)}</span>
                <span style="font-size:12.5px;color:var(--text-secondary)">识别出 <strong>${items.length}</strong> 条可导入源${skipped.length ? `，跳过 ${skipped.length} 条不兼容项` : ''}</span>
              </div>
              ${
                items.length > 0
                  ? `<div style="display:flex;gap:6px">
                       <button class="btn btn-sm" id="imp-select-all">全选</button>
                       <button class="btn btn-sm" id="imp-select-none">全不选</button>
                     </div>`
                  : ''
              }
            </div>

            ${
              items.length === 0
                ? `<div class="banner" style="margin:0">未提取到可导入的有效规则，请检查下方跳过原因或 JSON 结构。</div>`
                : `<div style="max-height:240px;overflow-y:auto;display:flex;flex-direction:column;gap:6px;padding-right:4px">
                     ${items
                       .map(
                         (it, idx) => `
                         <label style="display:flex;align-items:center;gap:10px;padding:8px 11px;border-radius:8px;background:rgba(255,255,255,0.035);border:1px solid var(--border-hairline);cursor:pointer">
                           <input type="checkbox" data-imp-idx="${idx}" ${selectedSet.has(idx) ? 'checked' : ''} />
                           <div style="min-width:0;flex:1">
                             <div style="display:flex;align-items:center;gap:7px;flex-wrap:wrap">
                               <span style="font-weight:600;font-size:13px">${escapeHtml(it.name)}</span>
                               <span class="tag tag-blue">${escapeHtml(it.formatBadge)}</span>
                               ${it.exists ? `<span class="tag tag-gold">覆盖已有</span>` : `<span class="tag tag-ok">新增</span>`}
                             </div>
                             <div style="font-size:11.5px;color:var(--text-tertiary);font-family:var(--font-mono);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;margin-top:2px">${escapeHtml(it.baseUrl || it.fileName)}</div>
                           </div>
                         </label>`
                       )
                       .join('')}
                   </div>`
            }

            ${
              skipped.length > 0
                ? `<details style="font-size:12px;color:var(--text-tertiary)">
                     <summary style="cursor:pointer;color:var(--text-secondary)">查看跳过的 ${skipped.length} 条不兼容项</summary>
                     <div style="margin-top:6px;display:flex;flex-direction:column;gap:3px;max-height:110px;overflow-y:auto">
                       ${skipped.map((s) => `<div>• <strong>${escapeHtml(s.name)}</strong>：${escapeHtml(s.reason)}</div>`).join('')}
                     </div>
                   </details>`
                : ''
            }
          `;

          previewBox.querySelectorAll('[data-imp-idx]').forEach((chk) => {
            chk.addEventListener('change', () => {
              const idx = Number(chk.getAttribute('data-imp-idx'));
              if (chk.checked) selectedSet.add(idx);
              else selectedSet.delete(idx);
              updateCommitBtn();
            });
          });

          previewBox.querySelector('#imp-select-all')?.addEventListener('click', () => {
            selectedSet = new Set(items.map((_, i) => i));
            renderPreview();
          });
          previewBox.querySelector('#imp-select-none')?.addEventListener('click', () => {
            selectedSet = new Set();
            renderPreview();
          });
          updateCommitBtn();
        };

        parseBtn.addEventListener('click', async () => {
          parseBtn.disabled = true;
          parseStatus.textContent = mode === 'url' ? '正在拉取并解析远程规则…' : '正在解析规则…';
          try {
            const payload =
              mode === 'url'
                ? { subscriptionUrl: urlInput.value.trim() }
                : mode === 'file'
                  ? { rawText: uploadedText }
                  : { rawText: rawArea.value };
            previewData = await api.previewRuleImport(payload);
            selectedSet = new Set((previewData.items || []).map((_, i) => i));
            parseStatus.textContent = `解析完成（${previewData.detectedFormat}）`;
            renderPreview();
          } catch (err) {
            previewData = null;
            selectedSet = new Set();
            parseStatus.textContent = '';
            previewBox.classList.remove('hidden');
            previewBox.innerHTML = `<div class="banner" style="margin:0">${escapeHtml(err.message)}</div>`;
            updateCommitBtn();
          } finally {
            parseBtn.disabled = false;
          }
        });

        commitBtn.addEventListener('click', async () => {
          if (!previewData || selectedSet.size === 0) return;
          commitBtn.disabled = true;
          try {
            const chosen = previewData.items.filter((_, idx) => selectedSet.has(idx));
            const res = await api.commitRuleImport(chosen, disableDemoChk.checked);
            showToast(
              `成功导入 ${res.importedCount} 条动漫源${res.disabledBuiltinDemo ? '，并已关闭内置测试源' : ''}`,
              { duration: 4200 }
            );
            closeModal();
            if (typeof onImported === 'function') onImported(res.sources);
          } catch (err) {
            showToast(`导入失败：${err.message}`, { duration: 4500 });
            commitBtn.disabled = false;
          }
        });
      },
    }
  );
}

