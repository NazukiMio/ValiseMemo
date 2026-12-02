// Zero-dependency single-file interactive UI for `valise ui`.
// Security: embeds initial JSON safely, builds all DOM nodes via createElement/textContent (never innerHTML with data),
// sends auth token exclusively via X-Valise-Token header on API calls, and strips ?token= from browser history on boot.

import type { ConsoleState } from './console-api.ts';

export interface RenderConsoleOptions {
  token: string | null;
}

function jsonForHtmlScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

export function renderConsoleHtml(initialState: ConsoleState | null, opts: RenderConsoleOptions): string {
  const payload = jsonForHtmlScript(initialState);
  const tok = jsonForHtmlScript(opts.token);

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>ValiseMemo Control Console</title>
<style>
:root {
  --bg: #f6f4ef;
  --surface: #ffffff;
  --surface-alt: #fbfaf7;
  --border: #e2ddd2;
  --border-strong: #cbc3b4;
  --text: #1c1b18;
  --muted: #656056;
  --accent: #1d5b4c;
  --accent-hover: #16473b;
  --accent-soft: #e7f2ee;
  --warn: #a15c07;
  --warn-soft: #fef5e7;
  --danger: #b42318;
  --danger-soft: #fef2f2;
  --ok: #18794e;
  --ok-soft: #ecfdf3;
  --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
  --radius: 10px;
  --shadow: 0 1px 2px rgba(28, 27, 24, 0.05);
}
* { box-sizing: border-box; }
body {
  margin: 0;
  background: var(--bg);
  color: var(--text);
  font-family: var(--sans);
  font-size: 14px;
  line-height: 1.5;
}
.topbar {
  position: sticky;
  top: 0;
  z-index: 20;
  background: rgba(255, 255, 255, 0.94);
  backdrop-filter: blur(8px);
  border-bottom: 1px solid var(--border);
  padding: 10px 20px;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}
.brand { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.brand h1 { margin: 0; font-size: 17px; font-weight: 700; letter-spacing: -0.01em; }
.mono { font-family: var(--mono); font-size: 12px; }
.pill {
  display: inline-flex; align-items: center; gap: 5px;
  padding: 2px 9px; border-radius: 999px; font-size: 12px; font-weight: 600;
  border: 1px solid var(--border); background: var(--surface-alt); color: var(--muted);
}
.pill.ok { background: var(--ok-soft); color: var(--ok); border-color: #b7ebc9; }
.pill.warn { background: var(--warn-soft); color: var(--warn); border-color: #f6d5a3; }
.pill.danger { background: var(--danger-soft); color: var(--danger); border-color: #f5c2be; }
.pill.accent { background: var(--accent-soft); color: var(--accent); border-color: #b9ddd2; }
.actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
button, .btn {
  appearance: none;
  border: 1px solid var(--border-strong);
  background: var(--surface);
  color: var(--text);
  padding: 6px 12px;
  border-radius: 7px;
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  transition: background 0.12s, border-color 0.12s;
}
button:hover { background: var(--surface-alt); border-color: #9e9585; }
button:disabled { opacity: 0.55; cursor: not-allowed; }
button.primary { background: var(--accent); color: #fff; border-color: var(--accent); }
button.primary:hover { background: var(--accent-hover); }
button.danger { background: var(--danger); color: #fff; border-color: var(--danger); }
button.danger:hover { background: #931c13; }
button.ghost { background: transparent; border-color: transparent; color: var(--muted); }
button.ghost:hover { background: var(--surface-alt); color: var(--text); }
button.sm { padding: 4px 9px; font-size: 12px; }

.nav {
  max-width: 1240px;
  margin: 0 auto;
  padding: 12px 20px 0;
  display: flex;
  gap: 6px;
  border-bottom: 1px solid var(--border);
  overflow-x: auto;
}
.tab {
  border: none;
  background: transparent;
  padding: 9px 14px;
  border-radius: 8px 8px 0 0;
  font-weight: 600;
  color: var(--muted);
  border-bottom: 2px solid transparent;
}
.tab.active { color: var(--accent); border-bottom-color: var(--accent); background: rgba(29, 91, 76, 0.06); }

main { max-width: 1240px; margin: 0 auto; padding: 16px 20px 72px; }
.grid { display: grid; gap: 14px; }
.grid-4 { grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); }
.grid-3 { grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); }
.grid-2 { grid-template-columns: repeat(auto-fit, minmax(360px, 1fr)); }
.card {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 15px 16px;
  box-shadow: var(--shadow);
}
.card h2, .card h3 { margin: 0 0 8px; font-size: 15px; font-weight: 700; }
.kpi-val { font-size: 24px; font-weight: 700; letter-spacing: -0.02em; }
.kpi-sub { font-size: 12px; color: var(--muted); margin-top: 2px; }
.muted { color: var(--muted); }
.small { font-size: 12px; }

.banner {
  padding: 10px 14px;
  border-radius: 8px;
  border: 1px solid var(--border);
  margin-bottom: 14px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}
.banner.warn { background: var(--warn-soft); border-color: #f6d5a3; color: #754104; }
.banner.danger { background: var(--danger-soft); border-color: #f5c2be; color: #7f1d1d; }
.banner.ok { background: var(--ok-soft); border-color: #b7ebc9; color: #115e3b; }

.field { display: flex; flex-direction: column; gap: 4px; margin-bottom: 11px; }
.field label { font-size: 12px; font-weight: 600; color: var(--text); }
.field input[type="text"], .field input[type="number"], .field input[type="date"], .field select, .field textarea {
  width: 100%;
  padding: 7px 10px;
  border: 1px solid var(--border-strong);
  border-radius: 7px;
  font-family: inherit;
  font-size: 13px;
  background: #fff;
  color: var(--text);
}
.field textarea { min-height: 76px; resize: vertical; }
.field input:focus, .field select:focus, .field textarea:focus { outline: 2px solid rgba(29, 91, 76, 0.25); border-color: var(--accent); }
.field-err { font-size: 12px; color: var(--danger); font-weight: 500; }
.field.has-error input, .field.has-error select, .field.has-error textarea { border-color: var(--danger); }

.check-row { display: flex; align-items: center; gap: 8px; margin-bottom: 8px; cursor: pointer; }
.preset-card {
  border: 2px solid var(--border);
  border-radius: 10px;
  padding: 12px 14px;
  background: var(--surface-alt);
  cursor: pointer;
  text-align: left;
}
.preset-card.selected { border-color: var(--accent); background: var(--accent-soft); }
.preset-card .title { font-weight: 700; font-size: 14px; display: flex; justify-content: space-between; align-items: center; }

.list { display: flex; flex-direction: column; gap: 8px; }
.row-item {
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 10px 12px;
  background: var(--surface-alt);
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 12px;
  flex-wrap: wrap;
}
.row-main { flex: 1 1 380px; min-width: 0; }
.row-actions { display: flex; gap: 6px; flex-wrap: wrap; align-items: center; }
.badges { display: flex; gap: 5px; flex-wrap: wrap; margin-bottom: 5px; }
.subtabs { display: flex; gap: 6px; margin-bottom: 12px; flex-wrap: wrap; }
.subtab { border-radius: 999px; padding: 5px 12px; font-size: 12px; }
.subtab.active { background: var(--accent); color: #fff; border-color: var(--accent); }

table { width: 100%; border-collapse: collapse; font-size: 13px; }
th, td { text-align: left; padding: 7px 8px; border-bottom: 1px solid var(--border); vertical-align: top; }
th { font-size: 12px; color: var(--muted); font-weight: 600; }

pre.box {
  background: #f2efe8;
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 10px 12px;
  font-family: var(--mono);
  font-size: 12px;
  overflow-x: auto;
  white-space: pre-wrap;
  word-break: break-word;
  margin: 6px 0 0;
}

.sticky-save {
  position: sticky;
  bottom: 12px;
  z-index: 15;
  margin-top: 14px;
  background: rgba(255, 255, 255, 0.96);
  border: 1px solid var(--border-strong);
  border-radius: 10px;
  padding: 10px 14px;
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 10px;
  box-shadow: 0 6px 20px rgba(0, 0, 0, 0.08);
}

.toast {
  position: fixed;
  right: 18px;
  top: 64px;
  z-index: 50;
  background: #1c1b18;
  color: #fff;
  padding: 10px 14px;
  border-radius: 9px;
  display: flex;
  align-items: center;
  gap: 10px;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.22);
  max-width: 440px;
}

.modal-backdrop {
  position: fixed;
  inset: 0;
  z-index: 60;
  background: rgba(28, 27, 24, 0.48);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
}
.modal {
  background: #fff;
  border-radius: 12px;
  border: 1px solid var(--border);
  width: 100%;
  max-width: 560px;
  max-height: 90vh;
  overflow-y: auto;
  padding: 18px 20px;
  box-shadow: 0 18px 40px rgba(0, 0, 0, 0.22);
}
.modal h3 { margin: 0 0 10px; font-size: 16px; }
.modal-foot { display: flex; justify-content: flex-end; gap: 8px; margin-top: 14px; }
.filters { display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 12px; align-items: center; }
.filters input, .filters select { padding: 6px 10px; border: 1px solid var(--border-strong); border-radius: 7px; font-size: 13px; background: #fff; }
</style>
</head>
<body>
<div id="app"></div>
<div id="toast-root"></div>
<script>
(() => {
  const EMBEDDED_TOKEN = ${tok};
  let ACTIVE_TOKEN = EMBEDDED_TOKEN;
  let STATE = ${payload};
  const STORAGE_KEY = 'valise_console_token';
  if (EMBEDDED_TOKEN) {
    try { sessionStorage.setItem(STORAGE_KEY, EMBEDDED_TOKEN); } catch {}
  } else {
    try { ACTIVE_TOKEN = sessionStorage.getItem(STORAGE_KEY); } catch {}
  }
  if (typeof history !== 'undefined' && location.search.includes('token=')) {
    try { history.replaceState(null, '', location.pathname); } catch {}
  }

  let lang = 'zh';
  let activeTab = 'overview';
  let memSubTab = 'memories';
  let searchQ = '';
  let filterStatus = 'active';
  let filterVis = 'all';
  let includePrivate = !!(STATE && STATE.include_private);
  let busy = false;
  let toastState = null;
  let modalState = null;
  let formDraft = null;
  let formError = null;
  let hermesDraft = null;
  let hermesResult = null;
  let hermesError = null;
  let scheduleError = null;
  let unlockInput = '';
  let unlockError = null;
  let memoryPage = STATE?.memory_items || { items: [], total: 0, has_more: false };
  let agendaPage = STATE?.agenda_items || { items: [], total: 0, has_more: false };
  let memSearchTimer = null;
  let scheduleDraft = { type: 'dated_event', title: '', date: '', time: '19:00', day: 'Mon', from: '', through: '' };

  const DICT = {
    zh: {
      title: 'ValiseMemo 控制中心',
      refresh: '刷新',
      showPrivate: '显示私密条目',
      hidePrivate: '隐藏私密条目',
      tabOverview: '总览与体检',
      tabSettings: '设置与模型',
      tabMemories: '记忆与时间线',
      tabHosts: '宿主接入',
      healthy: '运行正常',
      degraded: '降级运行',
      kpiActive: '有效记忆',
      kpiAgenda: '时间线条目',
      kpiNotebook: '暂存记事本',
      kpiTokens: '累计 Token',
      doctorTitle: '环境体检 (Doctor)',
      runFullDoctor: '运行完整体检（含守护进程）',
      profileTitle: '常驻画像与关照区',
      injectionsTitle: '最近记忆注入记录',
      batchesTitle: '最近整理批次',
      presetTitle: '隐私与记忆模式（一键预设）',
      presetReset: '切换时清除旧的单项覆盖',
      compileTitle: '记忆整理模型 (Compile)',
      compileToggle: '启用自动整理模型（关闭则仅保存原话，不发给外部模型）',
      apiKeyNote: '只填环境变量名（例如 VALISE_COMPILE_API_KEY），绝不在这里输入真实密钥。',
      registerLocal: '声明为本机可控模型（允许处理私密线索）',
      registerCloud: '切回云端模型（默认保护）',
      timelineSwitchTitle: '时间线抽取 (compile.agenda)',
      timelineToggle: '启用时间线（按时间锚点单独记录经历和安排，默认关闭）',
      embeddingTitle: '向量召回模型 (Embedding)',
      embeddingToggle: '启用本地向量语义召回（关闭则仅字面检索）',
      rerankTitle: '重排模型 (Reranker)',
      rerankToggle: '启用本地 Cross-Encoder 重排',
      privacyDetailTitle: '隐私细节、时区与保留方式',
      budgetsTitle: '上下文 Token 预算',
      saveSettings: '保存设置并通知守护进程',
      subMemories: '记忆条目',
      subTimeline: '时间线与日程表',
      subNotebook: '遗忘记事本',
      subPeople: '人物卡',
      searchPlaceholder: '搜索记忆摘要、条件或 ID…',
      edit: '编辑',
      approve: '确认通过',
      forget: '忘掉（进记事本）',
      restore: '还原记忆',
      delPerm: '彻底删除',
      undo: '撤销（还原）',
      cancel: '取消',
      save: '保存',
      confirmDelTitle: '确认彻底删除',
      confirmDelBtn: '确认彻底删除（不可恢复）',
      addSchedule: '添加到 schedule.md',
      claudeTitle: 'Claude Code 接入',
      hermesInitTitle: '新建 Hermes 隔离试用目录',
      hermesCfgTitle: '管理 Hermes 试用配置',
      createProfile: '创建试用目录',
      inspectProfile: '检查目录状态',
      saveHermes: '保存 Hermes 配置',
      emptyMemories: '当前筛选条件下没有记忆条目。',
      emptyAgenda: '当前没有时间线条目。开启时间线并在对话中提到具体日期后会自动生成。',
      emptyNotebook: '记事本为空。使用“忘掉”隐藏的记忆会暂存在这里，随时可还原。',
      emptyPeople: '还没有识别到人物卡。',
    },
    en: {
      title: 'ValiseMemo Control Console',
      refresh: 'Refresh',
      showPrivate: 'Show private',
      hidePrivate: 'Mask private',
      tabOverview: 'Overview & Health',
      tabSettings: 'Settings & Models',
      tabMemories: 'Memories & Timeline',
      tabHosts: 'Hosts',
      healthy: 'Normal',
      degraded: 'Degraded',
      kpiActive: 'Active Memories',
      kpiAgenda: 'Timeline Entries',
      kpiNotebook: 'Notebook',
      kpiTokens: 'Total Tokens',
      doctorTitle: 'Machine & Store Health (Doctor)',
      runFullDoctor: 'Run full check (with daemon)',
      profileTitle: 'Resident Profile & Care Area',
      injectionsTitle: 'Recent Turn Injections',
      batchesTitle: 'Recent Compile Batches',
      presetTitle: 'Privacy & Memory Preset',
      presetReset: 'Clear per-key overrides when switching',
      compileTitle: 'Compile Model Route',
      compileToggle: 'Enable compile model (off = keep raw text only)',
      apiKeyNote: 'Enter the environment variable NAME only (e.g. VALISE_COMPILE_API_KEY), never the secret key.',
      registerLocal: 'Register as local machine model',
      registerCloud: 'Treat as cloud provider',
      timelineSwitchTitle: 'Timeline Extraction (compile.agenda)',
      timelineToggle: 'Enable timeline extraction (off by default)',
      embeddingTitle: 'Vector Embedding Model',
      embeddingToggle: 'Enable local vector recall (off = lexical only)',
      rerankTitle: 'Cross-Encoder Reranker',
      rerankToggle: 'Enable local Cross-Encoder reranker',
      privacyDetailTitle: 'Privacy Policy, Forget Mode & Timezone',
      budgetsTitle: 'Context Token Budgets',
      saveSettings: 'Save Settings & Reload Daemon',
      subMemories: 'Memories',
      subTimeline: 'Timeline & Schedule',
      subNotebook: 'Notebook',
      subPeople: 'People',
      searchPlaceholder: 'Search gist, condition, or item ID…',
      edit: 'Edit',
      approve: 'Approve',
      forget: 'Forget',
      restore: 'Restore',
      delPerm: 'Delete for good',
      undo: 'Undo',
      cancel: 'Cancel',
      save: 'Save',
      confirmDelTitle: 'Confirm Permanent Deletion',
      confirmDelBtn: 'Delete Permanently',
      addSchedule: 'Add to schedule.md',
      claudeTitle: 'Claude Code Setup',
      hermesInitTitle: 'Create Isolated Hermes Trial Profile',
      hermesCfgTitle: 'Configure Hermes Profile',
      createProfile: 'Create Profile',
      inspectProfile: 'Inspect Profile',
      saveHermes: 'Save Hermes Config',
      emptyMemories: 'No memory items match the current filter.',
      emptyAgenda: 'No timeline entries yet. Enable timeline extraction and mention dated plans in conversation.',
      emptyNotebook: 'Notebook is empty. Memories hidden via Forget appear here and can be restored anytime.',
      emptyPeople: 'No person cards yet.',
    }
  };
  const t = (k) => DICT[lang][k] || k;

  function el(tag, attrs = {}, children = []) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined || v === null || v === false) continue;
      if (k === 'class') node.className = v;
      else if (k === 'text') node.textContent = String(v);
      else if (k === 'value') node.value = String(v);
      else if (k === 'checked') node.checked = Boolean(v);
      else if (k === 'disabled') node.disabled = Boolean(v);
      else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2).toLowerCase(), v);
      else node.setAttribute(k, String(v));
    }
    const list = Array.isArray(children) ? children : [children];
    for (const c of list) {
      if (c === undefined || c === null || c === false) continue;
      node.appendChild(typeof c === 'string' || typeof c === 'number' ? document.createTextNode(String(c)) : c);
    }
    return node;
  }

  function renderToast() {
    const tr = document.getElementById('toast-root');
    if (!tr) return;
    tr.replaceChildren();
    if (!toastState) return;
    tr.appendChild(el('div', { class: 'toast' }, [
      el('span', { class: 'small', text: toastState.msg }),
      toastState.actionLabel ? el('button', {
        class: 'sm primary',
        onClick: () => { const fn = toastState.actionFn; toastState = null; renderToast(); fn && fn(); },
      }, toastState.actionLabel) : null,
    ]));
  }

  function showToast(msg, actionLabel = null, actionFn = null) {
    toastState = { msg, actionLabel, actionFn };
    renderToast();
    setTimeout(() => {
      if (toastState && toastState.msg === msg) { toastState = null; renderToast(); }
    }, actionLabel ? 7000 : 3500);
  }

  async function api(method, path, body = null) {
    const opts = {
      method,
      headers: { 'X-Valise-Token': ACTIVE_TOKEN || '' },
    };
    if (body !== null) {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    const res = await fetch(path, opts);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (res.status === 403 && !EMBEDDED_TOKEN) {
        try { sessionStorage.removeItem(STORAGE_KEY); } catch {}
        ACTIVE_TOKEN = null;
        STATE = null;
      }
      const err = new Error(data.error || ('HTTP ' + res.status));
      err.status = res.status;
      err.field = data.field || null;
      err.hint = data.hint || null;
      throw err;
    }
    return data;
  }

  async function fetchMemoriesPage(append = false) {
    const offset = append ? memoryPage.items.length : 0;
    const qs = new URLSearchParams({
      tier: 'memory',
      status: filterStatus,
      visibility: filterVis,
      include_private: includePrivate ? '1' : '0',
      limit: '100',
      offset: String(offset),
    });
    if (searchQ.trim()) qs.set('q', searchQ.trim());
    try {
      const page = await api('GET', '/api/memories?' + qs.toString());
      memoryPage = append
        ? { items: [...memoryPage.items, ...page.items], total: page.total, has_more: page.has_more }
        : page;
      const box = document.getElementById('mem-list-box');
      if (box) renderMemoryListBox(box);
      else render();
    } catch (e) {
      showToast(e.message);
    }
  }

  async function fetchAgendaMore() {
    const qs = new URLSearchParams({
      tier: 'agenda',
      status: 'all',
      visibility: 'all',
      include_private: includePrivate ? '1' : '0',
      limit: '250',
      offset: String(agendaPage.items.length),
    });
    try {
      const page = await api('GET', '/api/memories?' + qs.toString());
      agendaPage = { items: [...agendaPage.items, ...page.items], total: page.total, has_more: page.has_more };
      render();
    } catch (e) {
      showToast(e.message);
    }
  }

  async function refreshState(preserveDraft = false) {
    if (!ACTIVE_TOKEN) { render(); return; }
    busy = true; render();
    try {
      STATE = await api('GET', '/api/state?include_private=' + (includePrivate ? '1' : '0'));
      agendaPage = STATE.agenda_items || { items: [], total: 0, has_more: false };
      if (!preserveDraft) formDraft = null;
      if (!hermesDraft) initHermesDraft();
      const qs = new URLSearchParams({
        tier: 'memory',
        status: filterStatus,
        visibility: filterVis,
        include_private: includePrivate ? '1' : '0',
        limit: String(Math.max(100, memoryPage.items.length || 100)),
        offset: '0',
      });
      if (searchQ.trim()) qs.set('q', searchQ.trim());
      memoryPage = await api('GET', '/api/memories?' + qs.toString());
    } catch (e) {
      showToast(e.message);
    } finally {
      busy = false; render();
    }
  }

  function initFormDraft() {
    const c = STATE.config;
    formDraft = {
      preset: c.preset,
      clear_preset_overrides: false,
      main_policy: c.main_policy,
      forget_mode: c.forget_mode,
      timezone: c.timezone || '',
      claude_code_model_location: c.agents.claude_code_model_location,
      hermes_model_location: c.agents.hermes_model_location,
      compile_enabled: c.compile.configured || !!(c.compile.base_url || c.compile.model),
      compile_base_url: c.compile.base_url,
      compile_model: c.compile.model,
      compile_api_key_env: c.compile.api_key_env,
      compile_reasoning_effort: c.compile.reasoning_effort,
      compile_cues: c.compile.cues,
      compile_private_cues: c.compile.private_cues,
      compile_use: c.compile.use,
      compile_agenda: c.compile.agenda,
      aux_base_url: c.compile.aux_base_url,
      aux_model: c.compile.aux_model,
      aux_api_key_env: c.compile.aux_api_key_env,
      aux_reasoning_effort: c.compile.aux_reasoning_effort,
      emb_enabled: c.embedding.enabled,
      emb_preset: c.embedding.preset,
      emb_mode: c.embedding.mode,
      emb_model: c.embedding.model,
      emb_dim: String(c.embedding.dim),
      emb_endpoint: c.embedding.endpoint,
      emb_python: c.embedding.python,
      emb_device: c.embedding.device,
      emb_dtype: c.embedding.dtype,
      emb_open_sim: String(c.embedding.open_similarity),
      emb_priv_sim: String(c.embedding.private_similarity),
      rerank_enabled: c.rerank.enabled,
      rerank_preset: c.rerank.preset,
      rerank_mode: c.rerank.mode,
      rerank_model: c.rerank.model,
      rerank_endpoint: c.rerank.endpoint,
      rerank_python: c.rerank.python,
      rerank_device: c.rerank.device,
      rerank_dtype: c.rerank.dtype,
      rerank_top_k: String(c.rerank.top_k),
      rerank_open_th: String(c.rerank.open_threshold),
      rerank_priv_th: String(c.rerank.private_threshold),
      budgets: {
        profile_tokens: String(c.budgets.profile_tokens),
        turn_tokens: String(c.budgets.turn_tokens),
        standing_tokens: String(c.budgets.standing_tokens),
        care_tokens: String(c.budgets.care_tokens),
        agenda_tokens: String(c.budgets.agenda_tokens),
        agenda_own_tokens: String(c.budgets.agenda_own_tokens),
        max_chars: String(c.budgets.max_chars),
      }
    };
  }

  function initHermesDraft() {
    if (!STATE) return;
    const h = STATE.hosts.hermes;
    hermesDraft = {
      new_profile_dir: '',
      profile_dir: h.detected_profile_dir || '',
      mode: h.mode || 'shadow',
      cli: h.cli !== false,
      chat_id: h.telegram_chat_id || '',
      user_id: h.telegram_user_id || '',
      rebind: true,
    };
  }

  if (STATE && !hermesDraft) initHermesDraft();

  function fmtTime(ts) {
    if (!ts) return '-';
    try { return new Date(ts * 1000).toLocaleString(lang === 'zh' ? 'zh-CN' : 'en-US', { hour12: false }); }
    catch { return String(ts); }
  }

  function fmtDateOnly(ts) {
    if (!ts) return '';
    try { return new Intl.DateTimeFormat('en-CA', { timeZone: STATE.timezone || 'UTC' }).format(new Date(ts * 1000)); }
    catch { return ''; }
  }

  function statusPill(status) {
    const cls = status === 'pass' || status === 'confirmed' || status === 'normal' ? 'ok'
      : status === 'warn' || status === 'candidate' || status === 'tentative' || status === 'degraded' ? 'warn'
      : status === 'fail' || status === 'contested' ? 'danger' : '';
    return el('span', { class: 'pill ' + cls, text: status });
  }

  function renderField(labelText, inputEl, errKey = null, helpText = null) {
    const hasErr = formError && formError.field === errKey;
    return el('div', { class: 'field' + (hasErr ? ' has-error' : '') }, [
      el('label', { text: labelText }),
      inputEl,
      helpText ? el('div', { class: 'small muted', text: helpText }) : null,
      hasErr ? el('div', { class: 'field-err', text: formError.message + (formError.hint ? ' — ' + formError.hint : '') }) : null,
    ]);
  }

  function renderOverview() {
    const snap = STATE.snapshot;
    const counts = snap?.overview?.counts;
    const degraded = snap?.overview?.degraded || [];
    const doctorChecks = STATE.doctor || [];
    const failCount = doctorChecks.filter((c) => c.status === 'fail').length;
    const warnCount = doctorChecks.filter((c) => c.status === 'warn').length;

    const banners = [];
    if (STATE.config_error) {
      banners.push(el('div', { class: 'banner danger' }, [
        el('span', { text: (lang === 'zh' ? '配置文件有误：' : 'Config error: ') + STATE.config_error }),
        el('button', { class: 'sm', onClick: () => { activeTab = 'settings'; render(); } }, lang === 'zh' ? '去修复设置' : 'Fix in Settings'),
      ]));
    }
    if (degraded.length) {
      banners.push(el('div', { class: 'banner warn' }, [
        el('div', {}, [
          el('strong', { text: lang === 'zh' ? '当前为降级状态：' : 'Running in degraded mode: ' }),
          el('span', { text: degraded.join('；') }),
        ]),
        el('button', { class: 'sm', onClick: () => { activeTab = 'settings'; render(); } }, lang === 'zh' ? '前往设置' : 'Configure'),
      ]));
    }

    const kpis = el('div', { class: 'grid grid-4' }, [
      el('div', { class: 'card' }, [
        el('div', { class: 'small muted', text: t('kpiActive') }),
        el('div', { class: 'kpi-val', text: counts ? counts.items_active : '-' }),
        el('div', { class: 'kpi-sub', text: counts ? \`open \${counts.by_visibility.open} / private \${counts.by_visibility.private} / sealed \${counts.by_visibility.sealed}\` : '' }),
      ]),
      el('div', { class: 'card' }, [
        el('div', { class: 'small muted', text: t('kpiAgenda') }),
        el('div', { class: 'kpi-val', text: counts ? counts.agenda_active : '-' }),
        el('div', { class: 'kpi-sub', text: (STATE.config.compile.agenda ? 'ON' : 'OFF') + ' · schedule.md: ' + (STATE.schedule.events.length + STATE.schedule.recurring.length) }),
      ]),
      el('div', { class: 'card' }, [
        el('div', { class: 'small muted', text: t('kpiNotebook') }),
        el('div', { class: 'kpi-val', text: counts ? counts.notebook : STATE.notebook.length }),
        el('div', { class: 'kpi-sub', text: (lang === 'zh' ? '待审候选 ' : 'Candidates ') + (counts?.by_status?.candidate ?? 0) }),
      ]),
      el('div', { class: 'card' }, [
        el('div', { class: 'small muted', text: t('kpiTokens') }),
        el('div', { class: 'kpi-val', text: snap ? snap.tokens.total_tokens : '-' }),
        el('div', { class: 'kpi-sub', text: snap ? \`\${snap.tokens.total_calls} calls · preset \${STATE.config.preset}\` : '' }),
      ]),
    ]);

    const doctorCard = el('div', { class: 'card' }, [
      el('div', { style: 'display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px;' }, [
        el('div', { style: 'display:flex;align-items:center;gap:8px;' }, [
          el('h2', { style: 'margin:0;', text: t('doctorTitle') }),
          statusPill(failCount ? 'fail' : warnCount ? 'warn' : 'pass'),
        ]),
        el('button', {
          class: 'sm',
          disabled: busy,
          onClick: async () => {
            busy = true; render();
            try {
              const r = await api('POST', '/api/doctor', { profile_dir: hermesDraft?.profile_dir || undefined });
              STATE.doctor = r.checks;
              showToast(r.ok ? (lang === 'zh' ? '体检全部通过' : 'All checks passed') : (lang === 'zh' ? '体检发现问题，请看下方提示' : 'Checks reported issues'));
            } catch (e) { showToast(e.message); }
            finally { busy = false; render(); }
          },
        }, t('runFullDoctor')),
      ]),
      el('div', { class: 'list' }, doctorChecks.map((c) => el('div', { class: 'row-item', style: 'padding:7px 10px;' }, [
        el('div', { class: 'row-main' }, [
          el('div', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;' }, [
            statusPill(c.status),
            el('strong', { text: c.name }),
            el('span', { class: 'small', text: c.detail }),
          ]),
          c.fix && (c.status === 'fail' || c.status === 'warn')
            ? el('div', { class: 'small muted', style: 'margin-top:3px;', text: (lang === 'zh' ? '建议：' : 'Fix: ') + c.fix }) : null,
        ]),
      ]))),
    ]);

    const profileCard = el('div', { class: 'card' }, [
      el('h2', { text: t('profileTitle') }),
      el('div', { class: 'small muted', text: snap ? \`mode: \${snap.resident.mode} · care: \${snap.care.enabled ? snap.care.selected + '/' + snap.care.eligible : 'off'}\` : '-' }),
      el('pre', { class: 'box', text: snap?.resident?.profile || (lang === 'zh' ? '(暂无常驻画像内容)' : '(Resident profile is empty)') }),
      snap?.care?.items?.length ? el('div', { style: 'margin-top:10px;' }, [
        el('div', { class: 'small muted', style: 'font-weight:600;', text: 'Care Area' }),
        ...snap.care.items.map((it) => el('div', { class: 'small', style: 'margin-top:4px;', text: \`• [\${it.kind}] \${it.gist}\` })),
      ]) : null,
    ]);

    const injCard = el('div', { class: 'card' }, [
      el('h2', { text: t('injectionsTitle') }),
      !(snap?.injections?.length)
        ? el('div', { class: 'small muted', text: lang === 'zh' ? '暂无注入记录。' : 'No turn injections recorded yet.' })
        : el('div', { class: 'list' }, snap.injections.slice(0, 8).map((inj) => el('div', { class: 'row-item', style: 'padding:8px 10px;' }, [
            el('div', { class: 'row-main' }, [
              el('div', { class: 'small' }, [
                el('strong', { class: 'mono', text: inj.injection_id }),
                el('span', { class: 'muted', text: \` · \${fmtTime(inj.ts)} · \${inj.token_estimate} tok · \${inj.items.length} items\` }),
              ]),
              el('div', { class: 'small muted', text: inj.items.map((x) => \`\${x.trigger}(\${x.score.toFixed(2)}): \${x.gist}\`).join(' | ') || '(empty)' }),
            ]),
          ]))),
    ]);

    const batchCard = el('div', { class: 'card' }, [
      el('h2', { text: t('batchesTitle') }),
      !(snap?.batches?.recent?.length)
        ? el('div', { class: 'small muted', text: lang === 'zh' ? '暂无后台整理批次。' : 'No compile batches yet.' })
        : el('table', {}, [
            el('thead', {}, el('tr', {}, [
              el('th', { text: 'Time' }), el('th', { text: 'Loc' }), el('th', { text: 'Records' }), el('th', { text: 'Created' }), el('th', { text: 'Dropped' }),
            ])),
            el('tbody', {}, snap.batches.recent.slice(0, 8).map((b) => el('tr', {}, [
              el('td', { class: 'small', text: fmtTime(b.ts) }),
              el('td', { class: 'small', text: b.location || '-' }),
              el('td', { class: 'small', text: b.records }),
              el('td', { class: 'small', text: b.created }),
              el('td', { class: 'small', text: b.change_dropped }),
            ]))),
          ]),
    ]);

    return el('div', { class: 'grid', style: 'gap:14px;' }, [
      ...banners,
      kpis,
      doctorCard,
      el('div', { class: 'grid grid-2' }, [profileCard, injCard]),
      batchCard,
    ]);
  }

  async function saveSettings() {
    formError = null;
    const d = formDraft;
    const num = (v, label) => {
      if (String(v).trim() === '') throw Object.assign(new Error('Value is required: ' + label), { field: label });
      const n = Number(v);
      if (!Number.isFinite(n)) throw Object.assign(new Error('Invalid number: ' + label), { field: label });
      return n;
    };
    busy = true; render();
    try {
      const payload = {
        preset: d.preset,
        clear_preset_overrides: d.clear_preset_overrides,
        main_policy: d.main_policy,
        forget_mode: d.forget_mode,
        timezone: d.timezone.trim() || null,
        agents: {
          claude_code_model_location: d.claude_code_model_location,
          hermes_model_location: d.hermes_model_location,
        },
        budgets: {
          profile_tokens: num(d.budgets.profile_tokens, 'budgets.profile_tokens'),
          turn_tokens: num(d.budgets.turn_tokens, 'budgets.turn_tokens'),
          standing_tokens: num(d.budgets.standing_tokens, 'budgets.standing_tokens'),
          care_tokens: num(d.budgets.care_tokens, 'budgets.care_tokens'),
          agenda_tokens: num(d.budgets.agenda_tokens, 'budgets.agenda_tokens'),
          agenda_own_tokens: num(d.budgets.agenda_own_tokens, 'budgets.agenda_own_tokens'),
          max_chars: num(d.budgets.max_chars, 'budgets.max_chars'),
        },
        compile: {
          enabled: d.compile_enabled,
          base_url: d.compile_base_url,
          model: d.compile_model,
          api_key_env: d.compile_api_key_env,
          reasoning_effort: d.compile_reasoning_effort,
          cues: d.compile_cues,
          private_cues: d.compile_private_cues,
          use: d.compile_use,
          agenda: d.compile_agenda,
          aux: {
            base_url: d.aux_base_url,
            model: d.aux_model,
            api_key_env: d.aux_api_key_env,
            reasoning_effort: d.aux_reasoning_effort,
          },
        },
        embedding: d.emb_enabled ? {
          enabled: true,
          preset: d.emb_preset,
          mode: d.emb_mode,
          model: d.emb_model,
          dim: num(d.emb_dim, 'embedding.dim'),
          endpoint: d.emb_mode === 'endpoint' ? d.emb_endpoint : undefined,
          python: d.emb_mode === 'sidecar' ? d.emb_python : undefined,
          device: d.emb_mode === 'sidecar' ? d.emb_device : undefined,
          dtype: d.emb_mode === 'sidecar' ? d.emb_dtype : undefined,
          open_similarity: num(d.emb_open_sim, 'embedding.open_similarity'),
          private_similarity: num(d.emb_priv_sim, 'embedding.private_similarity'),
        } : { enabled: false },
        rerank: d.rerank_enabled ? {
          enabled: true,
          preset: d.rerank_preset,
          mode: d.rerank_mode,
          model: d.rerank_model,
          endpoint: d.rerank_mode === 'endpoint' ? d.rerank_endpoint : undefined,
          python: d.rerank_mode === 'sidecar' ? d.rerank_python : undefined,
          device: d.rerank_mode === 'sidecar' ? d.rerank_device : undefined,
          dtype: d.rerank_mode === 'sidecar' ? d.rerank_dtype : undefined,
          top_k: num(d.rerank_top_k, 'rerank.top_k'),
          open_threshold: num(d.rerank_open_th, 'rerank.open_threshold'),
          private_threshold: num(d.rerank_priv_th, 'rerank.private_threshold'),
        } : { enabled: false },
      };
      const res = await api('PATCH', '/api/config', payload);
      await refreshState(false);
      showToast(res.reloaded
        ? (lang === 'zh' ? '设置已保存并热加载到守护进程' : 'Saved and reloaded running daemon')
        : (lang === 'zh' ? '设置已保存（守护进程下次启动时生效）' : 'Settings saved'));
    } catch (e) {
      formError = { field: e.field || 'general', message: e.message, hint: e.hint };
      showToast(e.message);
    } finally {
      busy = false; render();
    }
  }

  function renderSettings() {
    if (!formDraft) initFormDraft();
    const d = formDraft;
    const c = STATE.config;

    const presetCard = el('div', { class: 'card' }, [
      el('h2', { text: t('presetTitle') }),
      el('div', { class: 'grid grid-3' }, Object.entries(c.presets).map(([name, info]) => {
        const selected = d.preset === name;
        return el('button', {
          type: 'button',
          class: 'preset-card' + (selected ? ' selected' : ''),
          onClick: () => {
            d.preset = name;
            const v = info.values;
            d.main_policy = v.main_policy;
            d.forget_mode = v.forget_mode;
            d.compile_cues = v.cues;
            d.compile_use = v.use;
            d.budgets.care_tokens = String(v.care_tokens);
            d.budgets.profile_tokens = String(v.profile_tokens);
            d.budgets.turn_tokens = String(v.turn_tokens);
            d.clear_preset_overrides = true;
            render();
          },
        }, [
          el('div', { class: 'title' }, [
            el('span', { text: name.toUpperCase() }),
            selected ? el('span', { class: 'pill accent', text: lang === 'zh' ? '当前选中' : 'Selected' }) : null,
          ]),
          el('div', { class: 'small', style: 'margin-top:6px;', text: info.summary }),
          el('div', { class: 'small muted', style: 'margin-top:4px;', text: info.tradeoff }),
        ]);
      })),
      el('label', { class: 'check-row small', style: 'margin-top:10px;' }, [
        el('input', { type: 'checkbox', checked: d.clear_preset_overrides, onChange: (e) => { d.clear_preset_overrides = e.target.checked; } }),
        el('span', { text: t('presetReset') }),
      ]),
    ]);

    const compileCard = el('div', { class: 'card' }, [
      el('div', { style: 'display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;margin-bottom:8px;' }, [
        el('h2', { style: 'margin:0;', text: t('compileTitle') }),
        c.compile.configured
          ? el('span', { class: 'pill ' + (c.compile.location === 'local' ? 'ok' : 'accent'), text: c.compile.location === 'local' ? 'LOCAL (registered)' : 'CLOUD' })
          : el('span', { class: 'pill warn', text: 'OFF' }),
      ]),
      el('label', { class: 'check-row' }, [
        el('input', { type: 'checkbox', checked: d.compile_enabled, onChange: (e) => { d.compile_enabled = e.target.checked; render(); } }),
        el('span', { text: t('compileToggle') }),
      ]),
      d.compile_enabled ? el('div', { class: 'grid grid-2' }, [
        renderField('Endpoint URL', el('input', { type: 'text', value: d.compile_base_url, placeholder: 'https://api.openai.com/v1', onInput: (e) => { d.compile_base_url = e.target.value; } }), 'compile.base_url'),
        renderField('Model Name', el('input', { type: 'text', value: d.compile_model, placeholder: 'gpt-4o-mini / qwen-plus', onInput: (e) => { d.compile_model = e.target.value; } }), 'compile.model'),
        renderField('API Key Env Var Name', el('input', { type: 'text', value: d.compile_api_key_env, placeholder: 'VALISE_COMPILE_API_KEY', onInput: (e) => { d.compile_api_key_env = e.target.value; } }), 'compile.api_key_env', t('apiKeyNote') + (c.compile.api_key_env ? (c.compile.api_key_set ? ' (当前环境已设置)' : ' (当前环境未检测到该变量)') : '')),
        renderField('Reasoning Effort', el('select', { value: d.compile_reasoning_effort, onChange: (e) => { d.compile_reasoning_effort = e.target.value; } },
          ['medium', 'low', 'high', 'none'].map((o) => el('option', { value: o, selected: d.compile_reasoning_effort === o, text: o }))), 'compile.reasoning_effort'),
      ]) : null,
      d.compile_enabled ? el('div', { style: 'display:flex;gap:14px;flex-wrap:wrap;margin:6px 0 8px;' }, [
        el('label', { class: 'check-row small' }, [
          el('input', { type: 'checkbox', checked: d.compile_cues, onChange: (e) => { d.compile_cues = e.target.checked; } }),
          el('span', { text: 'Cues pass (写时线索)' }),
        ]),
        el('label', { class: 'check-row small' }, [
          el('input', { type: 'checkbox', checked: d.compile_use, onChange: (e) => { d.compile_use = e.target.checked; } }),
          el('span', { text: 'Use pass (有用性反馈)' }),
        ]),
        el('label', { class: 'check-row small' }, [
          el('input', { type: 'checkbox', checked: d.compile_private_cues, onChange: (e) => { d.compile_private_cues = e.target.checked; } }),
          el('span', { text: 'Private cues on cloud' }),
        ]),
      ]) : null,
      c.compile.configured ? el('div', { style: 'display:flex;gap:8px;flex-wrap:wrap;margin-top:6px;' }, [
        c.compile.location !== 'local'
          ? el('button', {
              class: 'sm',
              onClick: () => {
                modalState = {
                  kind: 'confirm_local',
                  host: c.compile.base_url,
                  model: c.compile.model,
                };
                render();
              },
            }, t('registerLocal'))
          : el('button', {
              class: 'sm',
              onClick: async () => {
                busy = true; render();
                try {
                  await api('POST', '/api/config/model-location', { location: 'cloud', confirmed: true });
                  await refreshState(true);
                  showToast(lang === 'zh' ? '已切回云端保护' : 'Switched to cloud mode');
                } catch (e) { showToast(e.message); }
                finally { busy = false; render(); }
              },
            }, t('registerCloud')),
      ]) : null,
    ]);

    const timelineCard = el('div', { class: 'card' }, [
      el('h2', { text: t('timelineSwitchTitle') }),
      el('label', { class: 'check-row' }, [
        el('input', { type: 'checkbox', checked: d.compile_agenda, onChange: (e) => { d.compile_agenda = e.target.checked; } }),
        el('span', { text: t('timelineToggle') }),
      ]),
      el('div', { class: 'small muted', text: lang === 'zh' ? '开启后每次批量整理会多一次轻量调用来记日期与日程。' : 'Adds one lightweight agenda pass per compile batch when enabled.' }),
    ]);

    const embCard = el('div', { class: 'card' }, [
      el('h2', { text: t('embeddingTitle') }),
      el('label', { class: 'check-row' }, [
        el('input', { type: 'checkbox', checked: d.emb_enabled, onChange: (e) => { d.emb_enabled = e.target.checked; render(); } }),
        el('span', { text: t('embeddingToggle') }),
      ]),
      d.emb_enabled ? el('div', { class: 'grid grid-2' }, [
        renderField('Preset', el('select', {
          value: d.emb_preset,
          onChange: (e) => {
            d.emb_preset = e.target.value;
            const p = c.embedding.presets[d.emb_preset];
            if (p) {
              d.emb_model = p.model;
              d.emb_dim = String(p.dim);
              d.emb_open_sim = String(p.open_similarity);
              d.emb_priv_sim = String(p.private_similarity);
            }
            render();
          },
        }, Object.keys(c.embedding.presets).map((k) => el('option', { value: k, selected: d.emb_preset === k, text: k }))), 'embedding.preset'),
        renderField('Connection Mode', el('select', {
          value: d.emb_mode,
          onChange: (e) => { d.emb_mode = e.target.value; render(); },
        }, [
          el('option', { value: 'endpoint', selected: d.emb_mode === 'endpoint', text: 'Loopback HTTP Endpoint (/v1/embeddings)' }),
          el('option', { value: 'sidecar', selected: d.emb_mode === 'sidecar', text: 'Managed Python Sidecar (torch venv)' }),
        ]), 'embedding'),
        renderField('Model ID', el('input', { type: 'text', value: d.emb_model, onInput: (e) => { d.emb_model = e.target.value; } }), 'embedding.model'),
        renderField('Vector Dim', el('input', { type: 'number', value: d.emb_dim, onInput: (e) => { d.emb_dim = e.target.value; } }), 'embedding.dim'),
        d.emb_mode === 'endpoint'
          ? renderField('Loopback Endpoint', el('input', { type: 'text', value: d.emb_endpoint, placeholder: 'http://127.0.0.1:18081/v1/embeddings', onInput: (e) => { d.emb_endpoint = e.target.value; } }), 'embedding.endpoint')
          : renderField('Sidecar Python (Absolute Path)', el('input', { type: 'text', value: d.emb_python, placeholder: '/path/to/venv/bin/python', onInput: (e) => { d.emb_python = e.target.value; } }), 'embedding.python'),
        d.emb_mode === 'sidecar'
          ? renderField('Device', el('select', { value: d.emb_device, onChange: (e) => { d.emb_device = e.target.value; } },
              ['cpu', 'mps', 'cuda'].map((dv) => el('option', { value: dv, selected: d.emb_device === dv, text: dv }))), 'embedding.device')
          : renderField('Open / Private Similarity', el('div', { style: 'display:flex;gap:8px;' }, [
              el('input', { type: 'number', step: '0.005', value: d.emb_open_sim, onInput: (e) => { d.emb_open_sim = e.target.value; } }),
              el('input', { type: 'number', step: '0.005', value: d.emb_priv_sim, onInput: (e) => { d.emb_priv_sim = e.target.value; } }),
            ]), 'embedding.open_similarity'),
      ]) : null,
    ]);

    const rerankCard = el('div', { class: 'card' }, [
      el('h2', { text: t('rerankTitle') }),
      el('label', { class: 'check-row' }, [
        el('input', { type: 'checkbox', checked: d.rerank_enabled, onChange: (e) => { d.rerank_enabled = e.target.checked; render(); } }),
        el('span', { text: t('rerankToggle') }),
      ]),
      d.rerank_enabled ? el('div', { class: 'grid grid-2' }, [
        renderField('Preset', el('select', {
          value: d.rerank_preset,
          onChange: (e) => {
            d.rerank_preset = e.target.value;
            const p = c.rerank.presets[d.rerank_preset];
            if (p) {
              d.rerank_model = p.model;
              d.rerank_top_k = String(p.top_k);
              d.rerank_open_th = String(p.open_threshold);
              d.rerank_priv_th = String(p.private_threshold);
            }
            render();
          },
        }, Object.keys(c.rerank.presets).map((k) => el('option', { value: k, selected: d.rerank_preset === k, text: k }))), 'rerank.preset'),
        renderField('Connection Mode', el('select', {
          value: d.rerank_mode,
          onChange: (e) => { d.rerank_mode = e.target.value; render(); },
        }, [
          el('option', { value: 'endpoint', selected: d.rerank_mode === 'endpoint', text: 'Loopback HTTP Endpoint (/v1/rerank)' }),
          el('option', { value: 'sidecar', selected: d.rerank_mode === 'sidecar', text: 'Managed Python Sidecar (torch venv)' }),
        ]), 'rerank'),
        renderField('Model ID', el('input', { type: 'text', value: d.rerank_model, onInput: (e) => { d.rerank_model = e.target.value; } }), 'rerank.model'),
        renderField('Coarse Top-K', el('input', { type: 'number', value: d.rerank_top_k, onInput: (e) => { d.rerank_top_k = e.target.value; } }), 'rerank.top_k'),
        d.rerank_mode === 'endpoint'
          ? renderField('Loopback Endpoint', el('input', { type: 'text', value: d.rerank_endpoint, placeholder: 'http://127.0.0.1:18082/v1/rerank', onInput: (e) => { d.rerank_endpoint = e.target.value; } }), 'rerank.endpoint')
          : renderField('Sidecar Python (Absolute Path)', el('input', { type: 'text', value: d.rerank_python, placeholder: '/path/to/venv/bin/python', onInput: (e) => { d.rerank_python = e.target.value; } }), 'rerank.python'),
      ]) : null,
    ]);

    const privacyCard = el('div', { class: 'card' }, [
      el('h2', { text: t('privacyDetailTitle') }),
      el('div', { class: 'grid grid-3' }, [
        renderField('Main Policy', el('select', { value: d.main_policy, onChange: (e) => { d.main_policy = e.target.value; } }, [
          el('option', { value: 'care', selected: d.main_policy === 'care', text: lang === 'zh' ? 'care (关照区 + 话题触发)' : 'care (care area + topical)' }),
          el('option', { value: 'topic', selected: d.main_policy === 'topic', text: lang === 'zh' ? 'topic (仅话题触及时注入)' : 'topic (topical only)' }),
          el('option', { value: 'legacy', selected: d.main_policy === 'legacy', text: lang === 'zh' ? 'legacy (旧版严格自证)' : 'legacy (owner proof)' }),
        ]), 'main_policy'),
        renderField('Forget Mode', el('select', { value: d.forget_mode, onChange: (e) => { d.forget_mode = e.target.value; } }, [
          el('option', { value: 'keepsake', selected: d.forget_mode === 'keepsake', text: lang === 'zh' ? 'keepsake (进记事本，可还原)' : 'keepsake (notebook, restorable)' }),
          el('option', { value: 'simple', selected: d.forget_mode === 'simple', text: lang === 'zh' ? 'simple (确认后彻底删除)' : 'simple (delete after confirm)' }),
        ]), 'forget_mode'),
        renderField('Timezone (IANA)', el('input', { type: 'text', value: d.timezone, placeholder: STATE.timezone, onInput: (e) => { d.timezone = e.target.value; } }), 'timezone'),
        renderField('Claude Code Model Location', el('select', { value: d.claude_code_model_location, onChange: (e) => { d.claude_code_model_location = e.target.value; } }, [
          el('option', { value: 'cloud', selected: d.claude_code_model_location === 'cloud', text: 'cloud' }),
          el('option', { value: 'local', selected: d.claude_code_model_location === 'local', text: 'local' }),
        ])),
        renderField('Hermes Model Location', el('select', { value: d.hermes_model_location, onChange: (e) => { d.hermes_model_location = e.target.value; } }, [
          el('option', { value: 'cloud', selected: d.hermes_model_location === 'cloud', text: 'cloud' }),
          el('option', { value: 'local', selected: d.hermes_model_location === 'local', text: 'local' }),
        ])),
      ]),
    ]);

    const budgetCard = el('div', { class: 'card' }, [
      el('h2', { text: t('budgetsTitle') }),
      el('div', { class: 'grid grid-4' }, Object.entries(d.budgets).map(([k, val]) =>
        renderField(k, el('input', { type: 'number', value: val, onInput: (e) => { d.budgets[k] = e.target.value; } }), 'budgets.' + k))),
    ]);

    return el('div', { class: 'grid', style: 'gap:14px;' }, [
      formError ? el('div', { class: 'banner danger' }, [
        el('div', {}, [el('strong', { text: formError.message }), formError.hint ? el('span', { class: 'small', text: ' — ' + formError.hint }) : null]),
        el('button', { class: 'sm', onClick: () => { formError = null; render(); } }, '×'),
      ]) : null,
      presetCard,
      compileCard,
      timelineCard,
      el('div', { class: 'grid grid-2' }, [embCard, rerankCard]),
      privacyCard,
      budgetCard,
      el('div', { class: 'sticky-save' }, [
        el('span', { class: 'small muted', text: lang === 'zh' ? '修改将原子写入 valise.json（仅本机用户可读）并记录审计日志。' : 'Saves atomically to valise.json (0600) and logs to audit_log.' }),
        el('div', { style: 'display:flex;gap:8px;' }, [
          el('button', { onClick: () => { formDraft = null; formError = null; render(); } }, lang === 'zh' ? '重置未保存改动' : 'Reset'),
          el('button', { class: 'primary', disabled: busy, onClick: saveSettings }, t('saveSettings')),
        ]),
      ]),
    ]);
  }

  function openEditModal(item) {
    modalState = {
      kind: 'edit_item',
      item,
      gist: item.redacted ? '' : item.gist,
      detail: item.redacted ? '' : (item.detail || ''),
      condition: item.redacted ? '' : (item.condition || ''),
      importance: String(item.importance),
      visibility: item.visibility,
      locked: !!item.locked,
      occurs_from_date: fmtDateOnly(item.occurs_from_ts),
      occurs_to_date: fmtDateOnly(item.occurs_to_ts),
      occurs_precision: item.occurs_precision || 'day',
    };
    render();
  }

  async function requestDeletePreview(spec) {
    busy = true; render();
    try {
      const res = await api('POST', spec.kind === 'item'
        ? '/api/memories/' + encodeURIComponent(spec.item_id) + '/delete-preview'
        : '/api/notebook/delete-preview', spec.kind === 'item' ? {} : { item_id: spec.item_id || undefined });
      modalState = { kind: 'delete_confirm', spec, preview: res.preview, confirm_token: res.confirm_token };
    } catch (e) {
      showToast(e.message);
    } finally {
      busy = false; render();
    }
  }

  function renderMemoryListBox(box) {
    box.replaceChildren();
    const filtered = memoryPage.items || [];
    if (!filtered.length) {
      box.appendChild(el('div', { class: 'card small muted', text: t('emptyMemories') }));
      return;
    }
    box.appendChild(el('div', { class: 'small muted', style: 'margin-bottom:8px;', text: (lang === 'zh' ? '已显示 ' : 'Showing ') + filtered.length + ' / ' + memoryPage.total }));
    box.appendChild(el('div', { class: 'list' }, filtered.map((it) => el('div', { class: 'row-item' }, [
      el('div', { class: 'row-main' }, [
        el('div', { class: 'badges' }, [
          statusPill(it.status),
          el('span', { class: 'pill', text: it.partition + '/' + it.kind }),
          el('span', { class: 'pill ' + (it.visibility === 'open' ? '' : 'warn'), text: it.visibility }),
          it.in_notebook ? el('span', { class: 'pill warn', text: 'in notebook' }) : null,
          it.locked ? el('span', { class: 'pill accent', text: 'locked' }) : null,
          el('span', { class: 'pill mono', text: it.item_id }),
        ]),
        el('div', { style: 'font-weight:600;', text: it.gist }),
        it.condition ? el('div', { class: 'small muted', text: 'Condition: ' + it.condition }) : null,
        el('div', { class: 'small muted', text: \`imp=\${it.importance} · uses=\${it.use_count} · cues=\${it.cue_count} · v\${it.version} · updated \${fmtTime(it.updated_ts)}\` }),
      ]),
      el('div', { class: 'row-actions' }, [
        it.status === 'candidate' ? el('button', {
          class: 'sm primary',
          onClick: async () => {
            try { await api('POST', '/api/memories/' + encodeURIComponent(it.item_id) + '/approve', {}); await refreshState(true); showToast('Approved'); }
            catch (e) { showToast(e.message); }
          },
        }, t('approve')) : null,
        el('button', { class: 'sm', disabled: !!it.redacted, title: it.redacted ? (lang === 'zh' ? '请先在右上角开启“显示私密条目”' : 'Enable Show private first') : '', onClick: () => openEditModal(it) }, t('edit')),
        !it.in_notebook ? el('button', {
          class: 'sm',
          onClick: async () => {
            try {
              await api('POST', '/api/memories/' + encodeURIComponent(it.item_id) + '/forget', {});
              await refreshState(true);
              showToast(lang === 'zh' ? '已移入遗忘记事本' : 'Moved to notebook', t('undo'), async () => {
                await api('POST', '/api/notebook/' + encodeURIComponent(it.item_id) + '/restore', {});
                await refreshState(true);
                showToast(lang === 'zh' ? '已还原该记忆' : 'Restored');
              });
            } catch (e) { showToast(e.message); }
          },
        }, t('forget')) : null,
        el('button', { class: 'sm danger', onClick: () => requestDeletePreview({ kind: 'item', item_id: it.item_id }) }, t('delPerm')),
      ]),
    ]))));
    if (memoryPage.has_more) {
      box.appendChild(el('div', { style: 'margin-top:10px;text-align:center;' }, el('button', {
        class: 'sm',
        onClick: () => fetchMemoriesPage(true),
      }, lang === 'zh' ? '加载更多' : 'Load more')));
    }
  }

  function renderMemories() {
    const subtabs = el('div', { class: 'subtabs' }, [
      ['memories', t('subMemories') + ' (' + memoryPage.total + ')'],
      ['timeline', t('subTimeline') + ' (' + agendaPage.total + ')'],
      ['notebook', t('subNotebook') + ' (' + STATE.notebook.length + ')'],
      ['people', t('subPeople') + ' (' + (STATE.snapshot?.people?.length || 0) + ')'],
    ].map(([k, label]) => el('button', {
      class: 'subtab' + (memSubTab === k ? ' active' : ''),
      onClick: () => { memSubTab = k; render(); },
    }, label)));

    let body;
    if (memSubTab === 'memories') {
      const listBox = el('div', { id: 'mem-list-box' });
      renderMemoryListBox(listBox);
      body = el('div', {}, [
        el('div', { class: 'filters' }, [
          el('input', {
            type: 'text',
            value: searchQ,
            placeholder: t('searchPlaceholder'),
            style: 'min-width:240px;flex:1;',
            onInput: (e) => {
              searchQ = e.target.value;
              if (memSearchTimer) clearTimeout(memSearchTimer);
              memSearchTimer = setTimeout(() => fetchMemoriesPage(false), 180);
            },
          }),
          el('select', { value: filterStatus, onChange: (e) => { filterStatus = e.target.value; fetchMemoriesPage(false); } }, [
            el('option', { value: 'active', selected: filterStatus === 'active', text: 'Active (confirmed/tentative/candidate)' }),
            el('option', { value: 'candidate', selected: filterStatus === 'candidate', text: 'Candidates only' }),
            el('option', { value: 'all', selected: filterStatus === 'all', text: 'All statuses' }),
          ]),
          el('select', { value: filterVis, onChange: (e) => { filterVis = e.target.value; fetchMemoriesPage(false); } }, [
            el('option', { value: 'all', selected: filterVis === 'all', text: 'All visibility' }),
            el('option', { value: 'open', selected: filterVis === 'open', text: 'open' }),
            el('option', { value: 'private', selected: filterVis === 'private', text: 'private' }),
            el('option', { value: 'sealed', selected: filterVis === 'sealed', text: 'sealed' }),
          ]),
        ]),
        listBox,
      ]);
    } else if (memSubTab === 'timeline') {
      const agendaItems = agendaPage.items || [];
      const agendaOn = STATE.config.compile.agenda;
      body = el('div', { class: 'grid', style: 'gap:14px;' }, [
        el('div', { class: 'banner ' + (agendaOn ? 'ok' : 'warn') }, [
          el('div', {}, [
            el('strong', { text: lang === 'zh' ? '时间线自动抽取：' : 'Timeline Extraction: ' }),
            el('span', { text: agendaOn ? (lang === 'zh' ? '已开启' : 'Enabled') : (lang === 'zh' ? '未开启（默认关闭）' : 'Off (default)') }),
          ]),
          el('button', {
            class: 'sm',
            onClick: async () => {
              try {
                await api('PATCH', '/api/config', { compile: { agenda: !agendaOn } });
                await refreshState(false);
                showToast(!agendaOn ? (lang === 'zh' ? '已开启时间线抽取' : 'Timeline enabled') : (lang === 'zh' ? '已关闭时间线抽取' : 'Timeline disabled'));
              } catch (e) { showToast(e.message); }
            },
          }, agendaOn ? (lang === 'zh' ? '关闭时间线' : 'Disable') : (lang === 'zh' ? '开启时间线' : 'Enable')),
        ]),
        el('div', { class: 'card' }, [
          el('h2', { text: lang === 'zh' ? '时间线条目 (Agenda)' : 'Timeline Entries (Agenda)' }),
          !agendaItems.length
            ? el('div', { class: 'small muted', text: t('emptyAgenda') })
            : el('div', { class: 'list' }, agendaItems.map((it) => el('div', { class: 'row-item' }, [
                el('div', { class: 'row-main' }, [
                  el('div', { class: 'badges' }, [
                    statusPill(it.status),
                    el('span', { class: 'pill accent', text: fmtDateOnly(it.occurs_from_ts) + (it.occurs_to_ts && fmtDateOnly(it.occurs_to_ts) !== fmtDateOnly(it.occurs_from_ts) ? ' .. ' + fmtDateOnly(it.occurs_to_ts) : '') }),
                    it.occurs_precision ? el('span', { class: 'pill', text: it.occurs_precision }) : null,
                    el('span', { class: 'pill ' + (it.visibility === 'open' ? '' : 'warn'), text: it.visibility }),
                  ]),
                  el('div', { style: 'font-weight:600;', text: it.gist }),
                ]),
                el('div', { class: 'row-actions' }, [
                  el('button', { class: 'sm', disabled: !!it.redacted, onClick: () => openEditModal(it) }, t('edit')),
                  el('button', { class: 'sm danger', onClick: () => requestDeletePreview({ kind: 'item', item_id: it.item_id }) }, t('delPerm')),
                ]),
              ]))),
          agendaPage.has_more ? el('div', { style: 'margin-top:10px;' }, el('button', { class: 'sm', onClick: fetchAgendaMore }, lang === 'zh' ? '加载更多时间线' : 'Load more')) : null,
        ]),
        el('div', { class: 'card' }, [
          el('h2', { text: 'schedule.md' }),
          el('div', { class: 'small muted mono', style: 'margin-bottom:8px;', text: STATE.schedule.path }),
          STATE.schedule.issues.length ? el('div', { class: 'banner danger' }, el('span', {
            text: (lang === 'zh' ? 'schedule.md 存在格式问题：' : 'schedule.md format issues: ') + STATE.schedule.issues.map((x) => 'L' + x.line + ': ' + x.message).join('; '),
          })) : null,
          el('div', { class: 'grid grid-2' }, [
            el('div', {}, [
              el('h3', { text: lang === 'zh' ? '单次约会 (Dated Events)' : 'Dated Events' }),
              !STATE.schedule.events.length
                ? el('div', { class: 'small muted', text: '-' })
                : el('table', {}, [
                    el('thead', {}, el('tr', {}, [el('th', { text: 'Title' }), el('th', { text: 'Date' }), el('th', { text: 'Time' }), el('th', { text: '' })])),
                    el('tbody', {}, STATE.schedule.events.map((ev) => el('tr', {}, [
                      el('td', { text: ev.title }),
                      el('td', { text: ev.date }),
                      el('td', { text: ev.time }),
                      el('td', { style: 'white-space:nowrap;' }, [
                        el('button', {
                          class: 'sm',
                          style: 'margin-right:4px;',
                          onClick: () => {
                            modalState = { kind: 'edit_schedule', type: 'dated_event', id: ev.id, title: ev.title, date: ev.date, time: ev.time, error: null };
                            render();
                          },
                        }, t('edit')),
                        el('button', {
                          class: 'sm danger',
                          onClick: async () => {
                            try {
                              await api('DELETE', '/api/schedule', { type: 'dated_event', id: ev.id });
                              await refreshState(true);
                              showToast(lang === 'zh' ? '已删除日程' : 'Deleted schedule entry');
                            } catch (e) { showToast(e.message); }
                          },
                        }, lang === 'zh' ? '删除' : 'Delete'),
                      ]),
                    ]))),
                  ]),
              el('h3', { style: 'margin-top:12px;', text: lang === 'zh' ? '固定循环 (Recurring)' : 'Recurring' }),
              !STATE.schedule.recurring.length
                ? el('div', { class: 'small muted', text: '-' })
                : el('table', {}, [
                    el('thead', {}, el('tr', {}, [el('th', { text: 'Title' }), el('th', { text: 'Day' }), el('th', { text: 'Time' }), el('th', { text: '' })])),
                    el('tbody', {}, STATE.schedule.recurring.map((r) => el('tr', {}, [
                      el('td', { text: r.title }),
                      el('td', { text: r.day }),
                      el('td', { text: r.time }),
                      el('td', { style: 'white-space:nowrap;' }, [
                        el('button', {
                          class: 'sm',
                          style: 'margin-right:4px;',
                          onClick: () => {
                            modalState = { kind: 'edit_schedule', type: 'recurring', id: r.id, original_from: r.from, title: r.title, day: r.day, time: r.time, from: r.from, through: r.through, error: null };
                            render();
                          },
                        }, t('edit')),
                        el('button', {
                          class: 'sm danger',
                          onClick: async () => {
                            try {
                              await api('DELETE', '/api/schedule', { type: 'recurring', id: r.id, from: r.from });
                              await refreshState(true);
                              showToast(lang === 'zh' ? '已删除循环日程' : 'Deleted recurring entry');
                            } catch (e) { showToast(e.message); }
                          },
                        }, lang === 'zh' ? '删除' : 'Delete'),
                      ]),
                    ]))),
                  ]),
            ]),
            el('div', {}, [
              el('h3', { text: t('addSchedule') }),
              scheduleError ? el('div', { class: 'banner danger' }, el('span', { text: scheduleError })) : null,
              renderField('Type', el('select', { value: scheduleDraft.type, onChange: (e) => { scheduleDraft.type = e.target.value; scheduleError = null; render(); } }, [
                el('option', { value: 'dated_event', selected: scheduleDraft.type === 'dated_event', text: 'Dated Event (单次日程)' }),
                el('option', { value: 'recurring', selected: scheduleDraft.type === 'recurring', text: 'Recurring (每周/每日固定)' }),
              ])),
              renderField('Title', el('input', { type: 'text', value: scheduleDraft.title, placeholder: '牙医复诊 / 陶艺课', onInput: (e) => { scheduleDraft.title = e.target.value; } })),
              scheduleDraft.type === 'dated_event'
                ? renderField('Date (YYYY-MM-DD)', el('input', { type: 'date', value: scheduleDraft.date, onInput: (e) => { scheduleDraft.date = e.target.value; } }))
                : renderField('Day', el('select', { value: scheduleDraft.day, onChange: (e) => { scheduleDraft.day = e.target.value; } },
                    ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun', 'Daily'].map((dy) => el('option', { value: dy, selected: scheduleDraft.day === dy, text: dy })))),
              renderField('Time (HH:MM)', el('input', { type: 'text', value: scheduleDraft.time, placeholder: '19:00', onInput: (e) => { scheduleDraft.time = e.target.value; } })),
              el('button', {
                class: 'primary',
                onClick: async () => {
                  scheduleError = null;
                  try {
                    await api('POST', '/api/schedule', scheduleDraft);
                    scheduleDraft.title = '';
                    await refreshState(true);
                    showToast(lang === 'zh' ? '已写入 schedule.md' : 'Added to schedule.md');
                  } catch (e) { scheduleError = e.message; render(); }
                },
              }, t('addSchedule')),
            ]),
          ]),
        ]),
      ]);
    } else if (memSubTab === 'notebook') {
      body = el('div', { class: 'card' }, [
        el('div', { style: 'display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;' }, [
          el('h2', { style: 'margin:0;', text: t('subNotebook') }),
          STATE.notebook.length ? el('button', { class: 'sm danger', onClick: () => requestDeletePreview({ kind: 'notebook_all' }) }, lang === 'zh' ? '清空记事本（彻底删除）' : 'Delete All') : null,
        ]),
        !STATE.notebook.length
          ? el('div', { class: 'small muted', text: t('emptyNotebook') })
          : el('div', { class: 'list' }, STATE.notebook.map((n) => el('div', { class: 'row-item' }, [
              el('div', { class: 'row-main' }, [
                el('div', { class: 'badges' }, [
                  el('span', { class: 'pill', text: n.kind }),
                  el('span', { class: 'pill ' + (n.visibility === 'open' ? '' : 'warn'), text: n.visibility }),
                  el('span', { class: 'pill mono', text: n.item_id }),
                ]),
                el('div', { text: n.gist }),
              ]),
              el('div', { class: 'row-actions' }, [
                el('button', {
                  class: 'sm primary',
                  onClick: async () => {
                    try { await api('POST', '/api/notebook/' + encodeURIComponent(n.item_id) + '/restore', {}); await refreshState(true); showToast(lang === 'zh' ? '已还原记忆' : 'Restored'); }
                    catch (e) { showToast(e.message); }
                  },
                }, t('restore')),
                el('button', { class: 'sm danger', onClick: () => requestDeletePreview({ kind: 'notebook_item', item_id: n.item_id }) }, t('delPerm')),
              ]),
            ]))),
      ]);
    } else {
      const people = STATE.snapshot?.people || [];
      body = !people.length
        ? el('div', { class: 'card small muted', text: t('emptyPeople') })
        : el('div', { class: 'grid grid-2' }, people.map((p) => el('div', { class: 'card' }, [
            el('div', { style: 'display:flex;justify-content:space-between;align-items:center;' }, [
              el('h3', { style: 'margin:0;', text: p.display_name + (p.relation ? ' (' + p.relation + ')' : '') }),
              statusPill(p.status),
            ]),
            el('div', { class: 'small muted', style: 'margin:4px 0 8px;', text: \`mentions: \${p.mention_count} · sessions: \${p.session_count} · aliases: \${p.aliases.join(', ') || '-'}\` }),
            ...p.items.map((pi) => el('div', { class: 'small', style: 'padding:4px 0;border-top:1px solid var(--border);', text: \`[\${pi.visibility}] \${pi.gist}\` })),
          ])));
    }

    return el('div', {}, [subtabs, body]);
  }

  function renderHosts() {
    const cc = STATE.hosts.claude_code;
    const h = STATE.hosts.hermes;
    const storePath = STATE.snapshot?.overview?.store || '';

    const claudeCard = el('div', { class: 'card' }, [
      el('div', { style: 'display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;' }, [
        el('h2', { style: 'margin:0;', text: t('claudeTitle') }),
        statusPill(cc.mode || 'not seen yet'),
      ]),
      el('div', { class: 'small muted', text: cc.timing.exists
        ? \`Hooks: \${cc.timing.total} calls · recent ok \${cc.timing.ok_count}/\${cc.timing.recent_count} · p50=\${cc.timing.p50_ms ?? '-'}ms · p95=\${cc.timing.p95_ms ?? '-'}ms\`
        : (lang === 'zh' ? '尚未记录 Claude Code hook 调用耗时。' : 'No hook timing recorded yet.') }),
      el('div', { class: 'small', style: 'margin-top:10px;font-weight:600;', text: lang === 'zh' ? '启动命令（复制到终端）：' : 'Launch command:' }),
      el('pre', { class: 'box', text: \`export VALISE_STORE="\${storePath}"\nclaude --plugin-dir "\${cc.plugin_dir || './packages/claude-code'}"\` }),
    ]);

    const hermesInitCard = el('div', { class: 'card' }, [
      el('h2', { text: t('hermesInitTitle') }),
      el('div', { class: 'small muted', style: 'margin-bottom:8px;', text: lang === 'zh' ? '必须指定一个不存在或空的新目录，绝不会改写你现有的 Hermes 配置。' : 'Must be a new or empty directory; never modifies an existing Hermes profile.' }),
      renderField('New Profile Directory (Absolute Path)', el('input', {
        type: 'text',
        value: hermesDraft.new_profile_dir,
        placeholder: '/Users/you/hermes-valise-trial',
        onInput: (e) => { hermesDraft.new_profile_dir = e.target.value; },
      })),
      el('button', {
        class: 'primary',
        disabled: busy,
        onClick: async () => {
          hermesError = null;
          busy = true; render();
          try {
            const res = await api('POST', '/api/hosts/hermes/init', { profile_dir: hermesDraft.new_profile_dir });
            hermesDraft.profile_dir = res.profile_dir;
            hermesResult = res;
            showToast(lang === 'zh' ? '已创建 Hermes 隔离试用目录' : 'Created Hermes trial profile');
          } catch (e) { hermesError = e.message; showToast(e.message); }
          finally { busy = false; render(); }
        },
      }, t('createProfile')),
      hermesResult?.config_path ? el('pre', { class: 'box', text: \`Created: \${hermesResult.config_path}\nStart: HERMES_HOME="\${hermesResult.profile_dir}" hermes\` }) : null,
    ]);

    const hermesCfgCard = el('div', { class: 'card' }, [
      el('div', { style: 'display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;' }, [
        el('h2', { style: 'margin:0;', text: t('hermesCfgTitle') }),
        h.mode ? statusPill(h.mode) : null,
      ]),
      renderField('Hermes Profile Directory', el('div', { style: 'display:flex;gap:8px;' }, [
        el('input', { type: 'text', value: hermesDraft.profile_dir, placeholder: '/path/to/hermes-profile', style: 'flex:1;', onInput: (e) => { hermesDraft.profile_dir = e.target.value; } }),
        el('button', {
          class: 'sm',
          onClick: async () => {
            try {
              const res = await api('POST', '/api/hosts/hermes/inspect', { profile_dir: hermesDraft.profile_dir });
              hermesDraft.mode = res.block.mode || 'shadow';
              hermesDraft.cli = res.block.cli !== 'false';
              hermesDraft.chat_id = res.block.chat_id || '';
              hermesDraft.user_id = res.block.user_id || '';
              hermesResult = res;
              showToast(res.ok ? (lang === 'zh' ? '配置检查通过' : 'Profile OK') : (lang === 'zh' ? '检查发现待修项' : 'Profile check has issues'));
            } catch (e) { showToast(e.message); }
          },
        }, t('inspectProfile')),
      ])),
      el('div', { class: 'grid grid-2' }, [
        renderField('Mode', el('select', { value: hermesDraft.mode, onChange: (e) => { hermesDraft.mode = e.target.value; } }, [
          el('option', { value: 'shadow', selected: hermesDraft.mode === 'shadow', text: lang === 'zh' ? 'shadow (仅记录，不注入也不编译)' : 'shadow (record only, no inject/compile)' }),
          el('option', { value: 'active', selected: hermesDraft.mode === 'active', text: lang === 'zh' ? 'active (完整记忆注入与编译)' : 'active (full memory inject & compile)' }),
        ])),
        renderField('Telegram Chat ID (Numeric)', el('input', { type: 'text', value: hermesDraft.chat_id, placeholder: '123456789', onInput: (e) => { hermesDraft.chat_id = e.target.value; } })),
        renderField('Telegram User ID (Numeric)', el('input', { type: 'text', value: hermesDraft.user_id, placeholder: '123456789', onInput: (e) => { hermesDraft.user_id = e.target.value; } })),
      ]),
      el('label', { class: 'check-row small' }, [
        el('input', { type: 'checkbox', checked: hermesDraft.cli, onChange: (e) => { hermesDraft.cli = e.target.checked; } }),
        el('span', { text: 'Enable Hermes CLI entry' }),
      ]),
      el('label', { class: 'check-row small' }, [
        el('input', { type: 'checkbox', checked: hermesDraft.rebind, onChange: (e) => { hermesDraft.rebind = e.target.checked; } }),
        el('span', { text: lang === 'zh' ? '保存时同步重绑记忆库允许的入口列表' : 'Rebind allowed store entries on save' }),
      ]),
      el('button', {
        class: 'primary',
        disabled: busy,
        onClick: async () => {
          hermesError = null;
          busy = true; render();
          try {
            const res = await api('POST', '/api/hosts/hermes/update', {
              profile_dir: hermesDraft.profile_dir,
              mode: hermesDraft.mode,
              cli: hermesDraft.cli,
              telegram_chat_id: hermesDraft.chat_id,
              telegram_user_id: hermesDraft.user_id,
              rebind: hermesDraft.rebind,
            });
            hermesResult = res;
            await refreshState(true);
            showToast(lang === 'zh' ? 'Hermes 配置已更新' : 'Hermes profile updated');
          } catch (e) { hermesError = e.message; showToast(e.message); }
          finally { busy = false; render(); }
        },
      }, t('saveHermes')),
      hermesError ? el('div', { class: 'banner danger', style: 'margin-top:8px;' }, el('span', { text: hermesError })) : null,
      h.bound_entries.length ? el('div', { class: 'small muted', style: 'margin-top:8px;', text: 'Bound entries: ' + h.bound_entries.join(', ') }) : null,
      hermesResult?.checks ? el('div', { class: 'list', style: 'margin-top:10px;' }, hermesResult.checks.map((c) => el('div', { class: 'small' }, [statusPill(c.status), ' ', el('strong', { text: c.name }), ': ', c.detail]))) : null,
    ]);

    return el('div', { class: 'grid', style: 'gap:14px;' }, [
      claudeCard,
      el('div', { class: 'grid grid-2' }, [hermesInitCard, hermesCfgCard]),
    ]);
  }

  function renderModal() {
    if (!modalState) return null;
    if (modalState.kind === 'edit_item') {
      const m = modalState;
      const isAg = m.item.tier === 'agenda';
      return el('div', { class: 'modal-backdrop' }, el('div', { class: 'modal' }, [
        el('h3', { text: (lang === 'zh' ? '编辑条目 ' : 'Edit Item ') + m.item.item_id }),
        m.error ? el('div', { class: 'banner danger' }, el('span', { text: m.error })) : null,
        renderField('Summary (gist)', el('textarea', { value: m.gist, onInput: (e) => { m.gist = e.target.value; } })),
        m.item.kind !== 'rule' ? renderField('Detail', el('textarea', { value: m.detail, onInput: (e) => { m.detail = e.target.value; } })) : null,
        renderField('Condition', el('input', { type: 'text', value: m.condition, onInput: (e) => { m.condition = e.target.value; } })),
        el('div', { class: 'grid grid-2' }, [
          renderField('Visibility', el('select', { value: m.visibility, onChange: (e) => { m.visibility = e.target.value; } },
            ['open', 'private', 'sealed'].map((v) => el('option', { value: v, selected: m.visibility === v, text: v })))),
          renderField('Importance (1-4)', el('select', { value: m.importance, onChange: (e) => { m.importance = e.target.value; } },
            ['1', '2', '3', '4'].map((v) => el('option', { value: v, selected: m.importance === v, text: v })))),
        ]),
        isAg ? el('div', { class: 'grid grid-3' }, [
          renderField('Occurs From', el('input', { type: 'date', value: m.occurs_from_date, onInput: (e) => { m.occurs_from_date = e.target.value; } })),
          renderField('Occurs To', el('input', { type: 'date', value: m.occurs_to_date, onInput: (e) => { m.occurs_to_date = e.target.value; } })),
          renderField('Precision', el('select', { value: m.occurs_precision, onChange: (e) => { m.occurs_precision = e.target.value; } },
            ['day', 'weekend', 'week', 'month', 'season', 'year', 'approx'].map((p) => el('option', { value: p, selected: m.occurs_precision === p, text: p })))),
        ]) : null,
        el('label', { class: 'check-row small' }, [
          el('input', { type: 'checkbox', checked: m.locked, onChange: (e) => { m.locked = e.target.checked; } }),
          el('span', { text: lang === 'zh' ? '锁定（仅用户可改，整理模型不可覆写）' : 'Lock (user-only edits)' }),
        ]),
        el('div', { class: 'modal-foot' }, [
          el('button', { onClick: () => { modalState = null; render(); } }, t('cancel')),
          el('button', {
            class: 'primary',
            onClick: async () => {
              m.error = null;
              try {
                await api('PATCH', '/api/memories/' + encodeURIComponent(m.item.item_id), {
                  gist: m.gist,
                  detail: m.item.kind !== 'rule' ? m.detail : undefined,
                  condition: m.condition,
                  importance: Number(m.importance),
                  visibility: m.visibility,
                  locked: m.locked,
                  expected_version: m.item.version,
                  ...(isAg ? {
                    occurs_from_date: m.occurs_from_date,
                    occurs_to_date: m.occurs_to_date,
                    occurs_precision: m.occurs_precision,
                  } : {}),
                });
                modalState = null;
                await refreshState(true);
                showToast(lang === 'zh' ? '已保存修改' : 'Saved item');
              } catch (e) { m.error = e.message; render(); }
            },
          }, t('save')),
        ]),
      ]));
    }
    if (modalState.kind === 'edit_schedule') {
      const m = modalState;
      const isEv = m.type === 'dated_event';
      return el('div', { class: 'modal-backdrop' }, el('div', { class: 'modal' }, [
        el('h3', { text: lang === 'zh' ? '编辑日程条目' : 'Edit Schedule Entry' }),
        m.error ? el('div', { class: 'banner danger' }, el('span', { text: m.error })) : null,
        renderField('Title', el('input', { type: 'text', value: m.title, onInput: (e) => { m.title = e.target.value; } })),
        isEv
          ? renderField('Date (YYYY-MM-DD)', el('input', { type: 'date', value: m.date, onInput: (e) => { m.date = e.target.value; } }))
          : renderField('Day', el('select', { value: m.day, onChange: (e) => { m.day = e.target.value; } },
              ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun', 'Daily'].map((dy) => el('option', { value: dy, selected: m.day === dy, text: dy })))),
        renderField('Time (HH:MM)', el('input', { type: 'text', value: m.time, onInput: (e) => { m.time = e.target.value; } })),
        !isEv ? el('div', { class: 'grid grid-2' }, [
          renderField('From (Optional)', el('input', { type: 'date', value: m.from || '', onInput: (e) => { m.from = e.target.value; } })),
          renderField('Through (Optional)', el('input', { type: 'date', value: m.through || '', onInput: (e) => { m.through = e.target.value; } })),
        ]) : null,
        el('div', { class: 'modal-foot' }, [
          el('button', { onClick: () => { modalState = null; render(); } }, t('cancel')),
          el('button', {
            class: 'primary',
            onClick: async () => {
              m.error = null;
              try {
                await api('PATCH', '/api/schedule', isEv
                  ? { type: 'dated_event', id: m.id, title: m.title, date: m.date, time: m.time }
                  : { type: 'recurring', id: m.id, original_from: m.original_from, title: m.title, day: m.day, time: m.time, from: m.from, through: m.through });
                modalState = null;
                await refreshState(true);
                showToast(lang === 'zh' ? '已更新日程' : 'Updated schedule');
              } catch (e) { m.error = e.message; render(); }
            },
          }, t('save')),
        ]),
      ]));
    }
    if (modalState.kind === 'delete_confirm') {
      const m = modalState;
      const p = m.preview;
      return el('div', { class: 'modal-backdrop' }, el('div', { class: 'modal' }, [
        el('h3', { text: t('confirmDelTitle') }),
        el('div', { class: 'banner danger' }, el('span', {
          text: lang === 'zh'
            ? \`此操作将永久删除 \${p.deleted.length} 条记忆、\${p.result.records} 条关联对话原话（含助手复述）及 \${p.result.feedbackDropped} 条反馈，不可撤销。\`
            : \`Permanently deletes \${p.deleted.length} item(s), \${p.result.records} source record(s), and \${p.result.feedbackDropped} feedback row(s). Cannot be undone.\`,
        })),
        el('div', { class: 'list' }, p.deleted.slice(0, 8).map((d) => el('div', { class: 'small', text: \`• [\${d.kind}] \${d.gist}\` }))),
        el('div', { class: 'modal-foot' }, [
          el('button', { onClick: () => { modalState = null; render(); } }, t('cancel')),
          el('button', {
            class: 'danger',
            onClick: async () => {
              try {
                await api('POST', m.spec.kind === 'item'
                  ? '/api/memories/' + encodeURIComponent(m.spec.item_id) + '/delete-confirm'
                  : '/api/notebook/delete-confirm', {
                  confirm_token: m.confirm_token,
                  ...(m.spec.item_id ? { item_id: m.spec.item_id } : {}),
                });
                modalState = null;
                await refreshState(true);
                showToast(lang === 'zh' ? '已彻底删除' : 'Deleted permanently');
              } catch (e) { showToast(e.message); }
            },
          }, t('confirmDelBtn')),
        ]),
      ]));
    }
    if (modalState.kind === 'confirm_local') {
      const m = modalState;
      return el('div', { class: 'modal-backdrop' }, el('div', { class: 'modal' }, [
        el('h3', { text: lang === 'zh' ? '确认声明为本机可控模型' : 'Confirm Local Model Registration' }),
        el('p', { class: 'small', text: (lang === 'zh' ? '确认后，私密记忆与写作线索也会发往：' : 'Private memories and cues will be sent to: ') + m.model + ' @ ' + m.host }),
        el('p', { class: 'small muted', text: lang === 'zh' ? '只有当该地址确实运行在你自己控制的机器上（而非转发到云端商家的代理）时才点击确认。' : 'Confirm only if this server runs on hardware you control, not a cloud proxy.' }),
        el('div', { class: 'modal-foot' }, [
          el('button', { onClick: () => { modalState = null; render(); } }, t('cancel')),
          el('button', {
            class: 'primary',
            onClick: async () => {
              try {
                await api('POST', '/api/config/model-location', { location: 'local', confirmed: true });
                modalState = null;
                await refreshState(true);
                showToast(lang === 'zh' ? '已声明为本机模型' : 'Registered as local');
              } catch (e) { showToast(e.message); }
            },
          }, lang === 'zh' ? '确认是我本机/可控模型' : 'Confirm Local'),
        ]),
      ]));
    }
    return null;
  }

  function render() {
    const root = document.getElementById('app');
    root.replaceChildren();
    if (!STATE) {
      root.appendChild(el('main', { style: 'max-width:480px;margin-top:48px;' }, el('div', { class: 'card' }, [
        el('div', { style: 'display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;' }, [
          el('h2', { style: 'margin:0;', text: t('title') }),
          el('button', { class: 'sm', onClick: () => { lang = lang === 'zh' ? 'en' : 'zh'; render(); } }, lang === 'zh' ? 'EN' : '中文'),
        ]),
        el('p', { class: 'small muted', text: lang === 'zh'
          ? '请使用终端启动时打印的完整链接（含 token），或在下方粘贴本次启动的访问口令：'
          : 'Open the full URL printed by valise ui, or paste the launch token below:' }),
        unlockError ? el('div', { class: 'banner danger' }, el('span', { text: unlockError })) : null,
        renderField('Token', el('input', { type: 'text', value: unlockInput, placeholder: 'paste token...', onInput: (e) => { unlockInput = e.target.value; } })),
        el('button', {
          class: 'primary',
          disabled: busy,
          onClick: async () => {
            unlockError = null;
            const tok = unlockInput.trim();
            if (!tok) { unlockError = lang === 'zh' ? '请输入口令' : 'Token is required'; render(); return; }
            ACTIVE_TOKEN = tok;
            try { sessionStorage.setItem(STORAGE_KEY, tok); } catch {}
            await refreshState(false);
            if (!STATE) { unlockError = lang === 'zh' ? '口令无效或已过期' : 'Invalid or expired token'; render(); }
          },
        }, lang === 'zh' ? '解锁控制中心' : 'Unlock'),
      ])));
      renderToast();
      return;
    }
    const mode = STATE.snapshot?.overview?.mode || 'degraded';

    root.appendChild(el('header', { class: 'topbar' }, [
      el('div', { class: 'brand' }, [
        el('h1', { text: t('title') }),
        el('span', { class: 'pill mono', text: STATE.snapshot?.overview?.store || '' }),
        el('span', { class: 'pill ' + (mode === 'normal' ? 'ok' : 'warn'), text: mode === 'normal' ? t('healthy') : t('degraded') }),
      ]),
      el('div', { class: 'actions' }, [
        el('button', {
          class: 'sm',
          onClick: () => { includePrivate = !includePrivate; refreshState(true); },
        }, includePrivate ? t('hidePrivate') : t('showPrivate')),
        el('button', {
          class: 'sm',
          onClick: () => { lang = lang === 'zh' ? 'en' : 'zh'; render(); },
        }, lang === 'zh' ? 'EN' : '中文'),
        el('button', {
          class: 'sm',
          disabled: busy,
          onClick: () => refreshState(true),
        }, t('refresh')),
      ]),
    ]));

    root.appendChild(el('nav', { class: 'nav' }, [
      ['overview', t('tabOverview')],
      ['settings', t('tabSettings')],
      ['memories', t('tabMemories')],
      ['hosts', t('tabHosts')],
    ].map(([id, label]) => el('button', {
      class: 'tab' + (activeTab === id ? ' active' : ''),
      onClick: () => { activeTab = id; render(); },
    }, label))));

    const mainEl = el('main');
    if (activeTab === 'overview') mainEl.appendChild(renderOverview());
    else if (activeTab === 'settings') mainEl.appendChild(renderSettings());
    else if (activeTab === 'memories') mainEl.appendChild(renderMemories());
    else mainEl.appendChild(renderHosts());
    root.appendChild(mainEl);

    const modal = renderModal();
    if (modal) root.appendChild(modal);
    renderToast();
  }

  if (!STATE && ACTIVE_TOKEN) {
    render();
    refreshState(false);
  } else {
    render();
  }
})();
</script>
</body>
</html>`;
}
